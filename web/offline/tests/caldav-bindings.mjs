// Real-browser checks for W6 CalDAV binding and sync transaction helpers.
// Uses local static files, real IndexedDB and two browser connections; no DAV server.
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
  process.env.CHROMIUM,
  "/opt/hermes/tools/chromium-1254/chrome-linux64/chrome",
  "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome",
].filter(Boolean).find((candidate) => {
  try { fs.accessSync(candidate, fs.constants.X_OK); return true; } catch { return false; }
});
if (!chromiumPath) throw new Error("Chromium not found. Set CHROMIUM.");
const pageErrors = [];

async function startServer() {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url || "/", "http://localhost").pathname;
    requests.push(pathname);
    if (pathname === "/blank") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      return res.end("<!doctype html><title>blank</title>");
    }
    const relative = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    const target = path.resolve(APP_ROOT, relative);
    if (!target.startsWith(APP_ROOT + path.sep)) {
      res.writeHead(403, { "Content-Type": "text/plain" });
      return res.end("forbidden");
    }
    try {
      const body = await fsp.readFile(target);
      const type = target.endsWith(".html") ? "text/html; charset=utf-8"
        : target.endsWith(".mjs") || target.endsWith(".js") ? "text/javascript; charset=utf-8"
          : target.endsWith(".css") ? "text/css; charset=utf-8"
            : target.endsWith(".webmanifest") ? "application/manifest+json"
              : "application/octet-stream";
      res.writeHead(200, { "Content-Type": type, "Cache-Control": "no-store" });
      res.end(body);
    } catch {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("not found");
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return { server, requests, port: server.address().port };
}

async function setupPage(context, origin) {
  const page = await context.newPage();
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.goto(`${origin}/blank`, { waitUntil: "load" });
  await page.evaluate(async () => {
    const bindings = await import("/caldav-bindings.mjs");
    const caldav = await import("/caldav-store.mjs");
    const req = (request) => new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error("request failed"));
    });
    const txDone = (tx) => new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error("tx failed"));
      tx.onabort = () => reject(tx.error || new Error("tx aborted"));
    });
    const openRaw = (name, version, upgrade) => new Promise((resolve, reject) => {
      const request = indexedDB.open(name, version);
      if (upgrade) request.onupgradeneeded = (event) => upgrade(request.result, request.transaction, event);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error("open failed"));
      request.onblocked = () => reject(new Error("open blocked"));
    });
    const openV2 = (name) => openRaw(name, 2, (db, tx, event) => {
      const stores = { lists: "id", tasks: "id", filters: "id", settings: "key", imports: "id", order: "key" };
      for (const [store, keyPath] of Object.entries(stores)) {
        if (!db.objectStoreNames.contains(store)) db.createObjectStore(store, { keyPath });
      }
      caldav.createCaldavStores(db);
      if (event.oldVersion === 0) {
        tx.objectStore("lists").put({
          id: "inbox", name: "", color: "", icon: "", archived: false, sort: "due",
          showDone: false, defaultPriority: "none", defaultDueToday: false,
        });
        tx.objectStore("order").put({ key: "list:inbox", value: 0 });
      }
    });
    const read = async (db, store, key) => {
      const tx = db.transaction(store, "readonly");
      const done = txDone(tx);
      const value = await req(tx.objectStore(store).get(key));
      await done;
      return value;
    };
    const all = async (db, store) => {
      const tx = db.transaction(store, "readonly");
      const done = txDone(tx);
      const value = await req(tx.objectStore(store).getAll());
      await done;
      return value;
    };
    const put = async (db, store, value) => {
      const tx = db.transaction(store, "readwrite");
      const done = txDone(tx);
      tx.objectStore(store).put(value);
      await done;
    };
    const editTask = async (db, previous, next) => {
      const tx = db.transaction(["tasks", "order", "caldavBindings", "caldavTasks"], "readwrite");
      const done = txDone(tx);
      try {
        tx.objectStore("tasks").put(next);
        if (!previous) tx.objectStore("order").put({ key: `task:${next.id}`, value: Date.now() });
        const sidecar = await caldav.recordCaldavEdit(tx, previous, next);
        await done;
        return sidecar;
      } catch (error) {
        try { tx.abort(); } catch {}
        await done.catch(() => {});
        throw error;
      }
    };
    const makeTask = (id, list, title) => ({
      id, list, parent: null, title, notes: "", start: null, due: null, remind: null,
      priority: "none", tags: [], repeat: null, done: null, wontDo: false, project: false, attachments: [],
    });
    const errorInfo = (error) => ({ name: error?.name ?? null, code: error?.code ?? null, message: error?.message ?? String(error) });
    window.__cw = { bindings, caldav, req, txDone, openRaw, openV2, read, all, put, editTask, makeTask, errorInfo };
  });
  return page;
}

const INBOX = {
  id: "inbox", name: "", color: "", icon: "", archived: false, sort: "due",
  showDone: false, defaultPriority: "none", defaultDueToday: false,
};

async function testCreateAndDuplicate(browser, origin) {
  const context = await browser.newContext();
  const page = await setupPage(context, origin);
  const result = await page.evaluate(async () => {
    const { bindings, openV2, read, all, put, errorInfo } = window.__cw;
    const db = await openV2("bindings-create-db");
    const localList = { ...structuredClone({ id: "local-list", name: "Local", color: "#123456", icon: "", archived: false, sort: "due", showDone: false, defaultPriority: "low", defaultDueToday: false }) };
    const localTask = { id: "local-task", list: "local-list", parent: null, title: "Unbound", notes: "keep", start: null, due: null, remind: null, priority: "none", tags: [], repeat: null, done: null, wontDo: false, project: false, attachments: [] };
    await put(db, "lists", localList);
    await put(db, "tasks", localTask);
    await put(db, "order", { key: "list:local-list", value: 5 });
    await put(db, "order", { key: "task:local-task", value: 6 });

    const created = await bindings.createCaldavBinding(db, {
      collection: "https://DAV.EXAMPLE:443/cal/tasks",
      name: "  Tasks  ",
      principal: "/principals/alice/",
      username: "alice",
    });
    const storedList = await read(db, "lists", created.list.id);
    const storedBinding = await read(db, "caldavBindings", created.list.id);
    const storedOrder = await read(db, "order", `list:${created.list.id}`);

    const attempts = {};
    const capture = async (name, options) => {
      try {
        const value = await bindings.createCaldavBinding(db, options);
        attempts[name] = { ok: true, value: value.binding };
      } catch (error) {
        attempts[name] = { ok: false, error: errorInfo(error) };
      }
      return attempts[name];
    };
    await capture("missingSlashAlias", { collection: "https://dav.example/cal/tasks", name: "Alias" });
    await capture("hostCaseAlias", { collection: "https://DAV.example/cal/tasks/", name: "Alias" });
    await capture("encodedAlias", { collection: "https://dav.example/cal/%74asks/", name: "Alias" });
    await capture("exactDuplicate", { collection: "https://dav.example/cal/tasks/", name: "Alias" });
    await capture("passwordOption", { collection: "https://dav.example/other/", name: "Secret", password: "hunter2" });
    await capture("relative", { collection: "/cal/tasks/", name: "Relative" });

    await put(db, "caldavBindings", { listId: "legacy-list", collection: "https://dav.example/cal/legacy" });
    await capture("legacyAlias", { collection: "https://dav.example/cal/legacy/", name: "Legacy alias" });
    const legacyCanonicalAttempt = await capture("legacyDifferent", {
      collection: "https://dav.example/cal/legacy-other/", name: "Other",
    });

    const lists = await all(db, "lists");
    const orders = await all(db, "order");
    const bindingsRows = await all(db, "caldavBindings");
    const unchangedLocalList = await read(db, "lists", "local-list");
    const unchangedLocalTask = await read(db, "tasks", "local-task");
    const unchangedLocalOrder = await read(db, "order", "list:local-list");
    db.close();
    return {
      created: { list: created.list, binding: created.binding },
      storedList, storedBinding, storedOrder, attempts,
      legacyCanonicalAttempt: legacyCanonicalAttempt.ok,
      lists, orders, bindingsRows, unchangedLocalList, unchangedLocalTask, unchangedLocalOrder,
    };
  });

  assert.equal(result.created.binding.collection, "https://dav.example/cal/tasks/");
  assert.deepEqual(result.created.binding, {
    listId: result.created.list.id,
    collection: "https://dav.example/cal/tasks/",
    principal: "/principals/alice/",
    username: "alice",
  });
  assert.deepEqual(result.storedBinding, result.created.binding);
  assert.equal(result.storedList.name, "Tasks");
  assert.equal(result.storedList.id, result.created.list.id);
  assert.notEqual(result.storedList.id, "inbox");
  assert.deepEqual(result.storedOrder, { key: `list:${result.created.list.id}`, value: result.storedOrder.value });
  assert.equal(typeof result.storedOrder.value, "number");
  for (const key of ["missingSlashAlias", "hostCaseAlias", "encodedAlias", "exactDuplicate", "legacyAlias"]) {
    assert.equal(result.attempts[key].ok, false, `${key} should be rejected`);
    assert.equal(result.attempts[key].error.code, "duplicate-collection", key);
  }
  assert.equal(result.attempts.passwordOption.ok, false);
  assert.equal(result.attempts.passwordOption.error.name, "TypeError");
  assert.equal(result.attempts.relative.ok, false);
  assert.equal(result.attempts.relative.error.name, "TypeError");
  assert.equal(result.legacyCanonicalAttempt, true, "a different collection may still be bound");
  const bindingIds = result.bindingsRows.map((row) => row.listId).sort();
  const createdListIds = result.lists.filter((row) => row.id !== "inbox" && row.id !== "local-list")
    .map((row) => row.id);
  assert.equal(createdListIds.length, 2, "only successful creates add list rows");
  assert.ok(result.bindingsRows.length === 3, "two successful creates plus the seeded legacy binding");
  assert.ok(bindingIds.includes("legacy-list"));
  assert.ok(bindingIds.includes(result.created.list.id));
  assert.ok(!JSON.stringify(result.created.binding).match(/hunter2|password|authorization|secret/i));
  assert.deepEqual(result.unchangedLocalList, {
    id: "local-list", name: "Local", color: "#123456", icon: "", archived: false, sort: "due",
    showDone: false, defaultPriority: "low", defaultDueToday: false,
  });
  assert.equal(result.unchangedLocalTask.title, "Unbound");
  assert.equal(result.unchangedLocalTask.notes, "keep");
  assert.deepEqual(result.unchangedLocalOrder, { key: "list:local-list", value: 5 });
  assert.ok(result.lists.some((row) => row.id === "inbox"));
  assert.ok(!result.orders.some((row) => row.key === "list:legacy-list"), "failed duplicates leave no order rows");
  await context.close();
  console.log("PASS explicit binding creates dedicated list atomically and rejects duplicate/alias bindings without stray rows");
}

async function testSnapshotAndIdentity(browser, origin) {
  const context = await browser.newContext();
  const page = await setupPage(context, origin);
  const result = await page.evaluate(async () => {
    const { bindings, openV2, editTask, put, makeTask, errorInfo } = window.__cw;
    const db = await openV2("snapshot-db");
    const created = await bindings.createCaldavBinding(db, {
      collection: "https://dav.example/dav/cal/tasks/",
      name: "Bound",
      principal: "/principals/alice/",
      username: "alice",
    });
    const listId = created.list.id;
    await put(db, "lists", {
      id: "unbound-list", name: "Unbound list", color: "", icon: "", archived: false, sort: "due",
      showDone: false, defaultPriority: "none", defaultDueToday: false,
    });
    const boundA = makeTask("bound-a", listId, "Bound A");
    const boundB = makeTask("bound-b", listId, "Bound B");
    const unbound = makeTask("unbound-task", "unbound-list", "Unbound task");
    await editTask(db, null, boundA);
    const sidecarB = await editTask(db, null, boundB);
    await editTask(db, null, unbound);

    const snapshot = await bindings.loadCaldavSnapshot(db, listId, {
      collection: "https://dav.example/dav/cal/tasks/",
      principal: "/principals/alice/",
      username: "alice",
    });
    const legacyBinding = { listId: "legacy-load-list", collection: "https://dav.example/dav/legacy" };
    await put(db, "caldavBindings", legacyBinding);
    await put(db, "lists", { ...legacyBinding, id: "legacy-load-list", name: "Legacy", color: "", icon: "", archived: false, sort: "due", showDone: false, defaultPriority: "none", defaultDueToday: false });
    const legacySnapshot = await bindings.loadCaldavSnapshot(db, "legacy-load-list", {
      collection: "https://dav.example/dav/legacy/",
    });
    const capture = async (options) => {
      try {
        await bindings.loadCaldavSnapshot(db, listId, options);
        return { ok: true };
      } catch (error) {
        return { ok: false, error: errorInfo(error) };
      }
    };
    const wrongUsername = await capture({ username: "bob" });
    const wrongPrincipal = await capture({ principal: "/principals/bob/", username: "alice" });
    const missingIdentity = await capture({});
    const emptyUsername = await capture({ username: "" });
    const wrongCollection = await capture({ collection: "https://dav.example/dav/other/" });
    const unboundSnapshot = await bindings.loadCaldavSnapshot(db, "unbound-list");
    db.close();
    return {
      listId, snapshot, legacySnapshot, wrongUsername, wrongPrincipal, missingIdentity,
      emptyUsername, wrongCollection, unboundSnapshot, sidecarB,
    };
  });

  assert.equal(result.snapshot.collection, "https://dav.example/dav/cal/tasks/");
  assert.equal(result.snapshot.binding.listId, result.listId);
  assert.equal(result.snapshot.list.name, "Bound");
  assert.deepEqual(result.snapshot.sidecars.map((row) => row.taskId).sort(), ["bound-a", "bound-b"]);
  assert.deepEqual(result.snapshot.tasks.map((row) => row.id).sort(), ["bound-a", "bound-b"]);
  assert.ok(!result.snapshot.tasks.some((row) => row.id === "unbound-task"));
  assert.ok(!result.snapshot.sidecars.some((row) => row.taskId === "unbound-task"));
  assert.equal(result.legacySnapshot.collection, "https://dav.example/dav/legacy/");
  assert.equal(result.wrongUsername.ok, false);
  assert.equal(result.wrongUsername.error.code, "account-mismatch");
  assert.equal(result.wrongPrincipal.ok, false);
  assert.equal(result.wrongPrincipal.error.code, "account-mismatch");
  assert.equal(result.missingIdentity.ok, false, "persisted identity must be supplied");
  assert.equal(result.missingIdentity.error.code, "account-mismatch");
  assert.equal(result.emptyUsername.ok, false, "empty supplied username does not bypass persisted identity");
  assert.equal(result.emptyUsername.error.code, "account-mismatch");
  assert.equal(result.wrongCollection.ok, false);
  assert.equal(result.wrongCollection.error.code, "collection-mismatch");
  assert.equal(result.unboundSnapshot, null);
  await context.close();
  console.log("PASS bound snapshot loads only bound rows atomically and rejects mismatched account/collection identity");
}

async function testAttemptAndAck(browser, origin) {
  const context = await browser.newContext();
  const page = await setupPage(context, origin);
  const result = await page.evaluate(async () => {
    const { bindings, openV2, read, put, editTask, makeTask, errorInfo } = window.__cw;
    const db = await openV2("attempt-db");
    const created = await bindings.createCaldavBinding(db, {
      collection: "https://dav.example/cal/attempts/", name: "Attempts",
    });
    const listId = created.list.id;
    await put(db, "lists", {
      id: "untouched-list", name: "Untouched", color: "", icon: "", archived: false, sort: "due",
      showDone: false, defaultPriority: "none", defaultDueToday: false,
    });
    const taskA = makeTask("task-a", listId, "First local");
    const taskB = makeTask("task-b", listId, "Second local");
    const unbound = makeTask("task-unbound", "untouched-list", "Untouched task");
    const sidecarA = await editTask(db, null, taskA);
    const sidecarB = await editTask(db, null, taskB);
    await editTask(db, null, unbound);

    const capture = async (work) => {
      try { return { ok: true, value: await work() }; }
      catch (error) { return { ok: false, error: errorInfo(error) }; }
    };
    const body = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VTODO\r\nUID:first\r\nSUMMARY:First local\r\nEND:VTODO\r\nEND:VCALENDAR\r\n";
    const baseAttempt = (sidecar, overrides = {}) => ({
      id: "attempt-a",
      uid: sidecar.uid,
      href: sidecar.href,
      fields: { title: "First local", notes: "", start: null, due: null, completion: null },
      body,
      baseETag: null,
      resultEtag: null,
      ...overrides,
    });
    const localBase = { baseETag: null, baseFields: null };

    const wrongRevision = await capture(() => bindings.recordCaldavAttempt(db, {
      taskId: taskA.id, listId, revision: 2, expectedLocalBase: localBase, attempt: baseAttempt(sidecarA),
    }));
    const wrongIdentity = await capture(() => bindings.recordCaldavAttempt(db, {
      taskId: taskA.id, listId, revision: 1, expectedLocalBase: localBase,
      attempt: baseAttempt(sidecarA, { uid: "other-uid" }),
    }));
    const wrongHref = await capture(() => bindings.recordCaldavAttempt(db, {
      taskId: taskA.id, listId, revision: 1, expectedLocalBase: localBase,
      attempt: baseAttempt(sidecarA, { href: sidecarA.href.replace(/[^/]+$/, "other.ics") }),
    }));
    const wrongBaseETag = await capture(() => bindings.recordCaldavAttempt(db, {
      taskId: taskA.id, listId, revision: 1, expectedLocalBase: localBase,
      attempt: baseAttempt(sidecarA, { baseETag: "not-quoted" }),
    }));
    const wrongLocalBase = await capture(() => bindings.recordCaldavAttempt(db, {
      taskId: taskA.id, listId, revision: 1,
      expectedLocalBase: { baseETag: "\"stale-baseline\"", baseFields: null },
      attempt: baseAttempt(sidecarA),
    }));
    const wrongLocalBaseFields = await capture(() => bindings.recordCaldavAttempt(db, {
      taskId: taskA.id, listId, revision: 1,
      expectedLocalBase: {
        baseETag: null,
        baseFields: { title: "First local", notes: "", start: null, due: null, completion: null },
      },
      attempt: baseAttempt(sidecarA),
    }));
    const missingBody = await capture(() => bindings.recordCaldavAttempt(db, {
      taskId: taskA.id, listId, revision: 1, expectedLocalBase: localBase,
      attempt: (() => {
        const { body: ignored, ...withoutBody } = baseAttempt(sidecarA);
        return withoutBody;
      })(),
    }));
    const emptyBody = await capture(() => bindings.recordCaldavAttempt(db, {
      taskId: taskA.id, listId, revision: 1, expectedLocalBase: localBase,
      attempt: baseAttempt(sidecarA, { body: "" }),
    }));
    const credentialField = await capture(() => bindings.recordCaldavAttempt(db, {
      taskId: taskA.id, listId, revision: 1, expectedLocalBase: localBase,
      attempt: baseAttempt(sidecarA, { authorization: "Basic secret" }),
    }));
    const afterFailures = await read(db, "caldavTasks", taskA.id);

    const storedAttemptA = await bindings.recordCaldavAttempt(db, {
      taskId: taskA.id, listId, revision: 1, expectedLocalBase: localBase, attempt: baseAttempt(sidecarA),
    });
    const afterAttemptA = await read(db, "caldavTasks", taskA.id);
    const afterAttemptATask = await read(db, "tasks", taskA.id);
    const duplicateAttempt = await capture(() => bindings.recordCaldavAttempt(db, {
      taskId: taskA.id, listId, revision: 1, expectedLocalBase: localBase,
      attempt: baseAttempt(sidecarA, { id: "attempt-a2" }),
    }));
    const storedAttemptB = await bindings.recordCaldavAttempt(db, {
      taskId: taskB.id, listId, revision: 1, expectedLocalBase: localBase,
      attempt: {
        id: "attempt-b", uid: sidecarB.uid, href: sidecarB.href,
        fields: { title: "Second local", notes: "", start: null, due: null, completion: null },
        body: "BEGIN:VCALENDAR\r\nBEGIN:VTODO\r\nSUMMARY:Second local\r\nEND:VTODO\r\nEND:VCALENDAR\r\n",
        baseETag: null, resultEtag: null,
      },
    });

    const wrongAckId = await bindings.applyCaldavAck(db, {
      taskId: taskA.id, listId, attemptId: "attempt-other", etag: "\"etag-1\"",
      fields: storedAttemptA.fields,
    });
    const afterWrongAckId = await read(db, "caldavTasks", taskA.id);
    const wrongAckFields = await bindings.applyCaldavAck(db, {
      taskId: taskA.id, listId, attemptId: "attempt-a", etag: "\"etag-1\"",
      fields: { title: "Different", notes: "", start: null, due: null, completion: null },
    });
    const ackMissingFields = await capture(() => bindings.applyCaldavAck(db, {
      taskId: taskA.id, listId, attemptId: "attempt-a", etag: "\"etag-1\"",
    }));
    const badEtag = await capture(() => bindings.applyCaldavAck(db, {
      taskId: taskA.id, listId, attemptId: "attempt-a", etag: "weak", fields: storedAttemptA.fields,
    }));
    const afterRejectedAcks = await read(db, "caldavTasks", taskA.id);

    const newerTaskA = { ...taskA, title: "Newer after send" };
    const newerSidecarA = await editTask(db, taskA, newerTaskA);
    const ackA = await bindings.applyCaldavAck(db, {
      taskId: taskA.id, listId, attemptId: "attempt-a", etag: "\"etag-1\"",
      fields: storedAttemptA.fields,
    });
    const finalSidecarA = await read(db, "caldavTasks", taskA.id);
    const finalTaskA = await read(db, "tasks", taskA.id);
    const finalSidecarB = await read(db, "caldavTasks", taskB.id);
    const finalTaskB = await read(db, "tasks", taskB.id);
    const untouchedList = await read(db, "lists", "untouched-list");
    const untouchedTask = await read(db, "tasks", "task-unbound");

    const attemptA2 = await bindings.recordCaldavAttempt(db, {
      taskId: taskA.id, listId, revision: 2,
      expectedLocalBase: { baseETag: "\"etag-1\"", baseFields: storedAttemptA.fields },
      attempt: {
        id: "attempt-a2", uid: sidecarA.uid, href: sidecarA.href,
        fields: { title: "Newer after send", notes: "", start: null, due: null, completion: null },
        body: "BEGIN:VCALENDAR\r\nBEGIN:VTODO\r\nSUMMARY:Newer after send\r\nEND:VTODO\r\nEND:VCALENDAR\r\n",
        baseETag: "\"etag-1\"", resultEtag: null,
      },
    });
    const ackA2NotAdvanced = await bindings.applyCaldavAck(db, {
      taskId: taskA.id, listId, attemptId: attemptA2.id, etag: "\"etag-1\"",
      fields: { title: "Newer after send", notes: "", start: null, due: null, completion: null },
    });
    const afterAckA2NotAdvanced = await read(db, "caldavTasks", taskA.id);
    const cleanAckA2 = await bindings.applyCaldavAck(db, {
      taskId: taskA.id, listId, attemptId: attemptA2.id, etag: "\"etag-2\"",
      fields: { title: "Newer after send", notes: "", start: null, due: null, completion: null },
    });
    const cleanSidecarA = await read(db, "caldavTasks", taskA.id);
    const cleanTaskA = await read(db, "tasks", taskA.id);
    db.close();
    return {
      created, sidecarA, sidecarB, afterFailures, storedAttemptA, afterAttemptA, afterAttemptATask,
      duplicateAttempt, storedAttemptB, wrongAckId, afterWrongAckId, wrongAckFields, ackMissingFields,
      badEtag, afterRejectedAcks, newerSidecarA, ackA, finalSidecarA, finalTaskA, finalSidecarB, finalTaskB,
      untouchedList, untouchedTask, attemptA2, ackA2NotAdvanced, afterAckA2NotAdvanced,
      cleanAckA2, cleanSidecarA, cleanTaskA,
      errors: {
        wrongRevision, wrongIdentity, wrongHref, wrongBaseETag, wrongLocalBase,
        wrongLocalBaseFields, missingBody, emptyBody, credentialField,
      },
    };
  });

  for (const key of [
    "wrongRevision", "wrongIdentity", "wrongHref", "wrongBaseETag", "wrongLocalBase",
    "wrongLocalBaseFields", "missingBody", "emptyBody", "credentialField",
  ]) {
    assert.equal(result.errors[key].ok, false, `${key} should be rejected`);
  }
  assert.equal(result.storedAttemptA.id, "attempt-a");
  assert.equal(result.storedAttemptA.revision, 1);
  assert.equal(result.storedAttemptA.uid, result.sidecarA.uid);
  assert.equal(result.storedAttemptA.href, result.sidecarA.href);
  assert.deepEqual(result.storedAttemptA.fields, {
    title: "First local", notes: "", start: null, due: null, completion: null,
  });
  assert.equal(result.storedAttemptA.baseETag, null);
  assert.equal(result.storedAttemptA.resultEtag, null);
  assert.equal(result.storedAttemptA.body,
    "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VTODO\r\nUID:first\r\nSUMMARY:First local\r\nEND:VTODO\r\nEND:VCALENDAR\r\n");
  assert.equal(result.afterFailures.attempt, null, "failed attempt CAS leaves sidecar unchanged");
  assert.equal(result.afterAttemptA.revision, 1);
  assert.equal(result.afterAttemptA.dirty, true);
  assert.deepEqual(result.afterAttemptA.attempt, result.storedAttemptA);
  assert.equal(result.afterAttemptATask.title, "First local");
  assert.equal(result.duplicateAttempt.ok, false);
  assert.match(result.duplicateAttempt.error.message, /already recorded/i);
  assert.equal(result.storedAttemptB.id, "attempt-b");
  assert.equal(result.wrongAckId.applied, false);
  assert.equal(result.wrongAckId.reason, "attempt-mismatch");
  assert.deepEqual(result.afterWrongAckId.attempt, result.storedAttemptA, "unrelated attempt id is not cleared");
  assert.equal(result.wrongAckFields.applied, false);
  assert.equal(result.wrongAckFields.reason, "fields-mismatch");
  assert.equal(result.ackMissingFields.ok, false);
  assert.equal(result.ackMissingFields.error.name, "TypeError");
  assert.equal(result.badEtag.ok, false);
  assert.equal(result.badEtag.error.name, "TypeError");
  assert.deepEqual(result.afterRejectedAcks, result.afterAttemptA);
  assert.equal(result.newerSidecarA.revision, 2);
  assert.equal(result.newerSidecarA.dirty, true);
  assert.equal(result.newerSidecarA.attempt.id, "attempt-a");

  assert.equal(result.ackA.applied, true);
  assert.equal(result.finalSidecarA.baseETag, "\"etag-1\"");
  assert.deepEqual(result.finalSidecarA.baseFields, result.storedAttemptA.fields);
  assert.equal(result.finalSidecarA.attempt, null);
  assert.equal(result.finalSidecarA.dirty, true, "newer dirty revision stays pending");
  assert.equal(result.finalSidecarA.revision, 2);
  assert.equal(result.finalSidecarA.uid, result.sidecarA.uid);
  assert.equal(result.finalSidecarA.href, result.sidecarA.href);
  assert.equal(result.finalTaskA.title, "Newer after send", "newer local task is not overwritten by ack");
  assert.equal(result.finalSidecarB.attempt.id, "attempt-b", "another task's attempt is preserved");
  assert.equal(result.finalSidecarB.dirty, true);
  assert.equal(result.finalSidecarB.baseETag, null);
  assert.equal(result.finalTaskB.title, "Second local");
  assert.equal(result.untouchedList.name, "Untouched");
  assert.equal(result.untouchedTask.title, "Untouched task");

  assert.equal(result.cleanAckA2.applied, true);
  assert.equal(result.ackA2NotAdvanced.applied, false);
  assert.equal(result.ackA2NotAdvanced.reason, "etag-not-advanced");
  assert.deepEqual(result.afterAckA2NotAdvanced.attempt, result.attemptA2);
  assert.equal(result.afterAckA2NotAdvanced.dirty, true);
  assert.equal(result.cleanSidecarA.dirty, false);
  assert.equal(result.cleanSidecarA.attempt, null);
  assert.equal(result.cleanSidecarA.baseETag, "\"etag-2\"");
  assert.deepEqual(result.cleanSidecarA.baseFields, {
    title: "Newer after send", notes: "", start: null, due: null, completion: null,
  });
  assert.equal(result.cleanTaskA.title, "Newer after send");
  await context.close();
  console.log("PASS attempt CAS is immutable and exact; ack advances baseline, clears only matching attempt, preserves newer edit");
}

async function testMergedApplyAndIdentity(browser, origin) {
  const context = await browser.newContext({ timezoneId: "Europe/Moscow" });
  const page = await setupPage(context, origin);
  const result = await page.evaluate(async () => {
    const { bindings, openV2, read, put, editTask, makeTask, errorInfo } = window.__cw;
    const db = await openV2("apply-db");
    const created = await bindings.createCaldavBinding(db, {
      collection: "https://dav.example/cal/apply/", name: "Apply",
      principal: "/principals/alice/", username: "alice",
    });
    const listId = created.list.id;
    const identity = { principal: "/principals/alice/", username: "alice" };
    const capture = async (work) => {
      try { return { ok: true, value: await work() }; }
      catch (error) { return { ok: false, error: errorInfo(error) }; }
    };
    const body = (title) => `BEGIN:VCALENDAR\r\nBEGIN:VTODO\r\nSUMMARY:${title}\r\nEND:VTODO\r\nEND:VCALENDAR\r\n`;

    const mergedTask = makeTask("merged-task", listId, "Local title");
    const mergedSide = await editTask(db, null, mergedTask);
    const mergedAttempt = await bindings.recordCaldavAttempt(db, {
      taskId: mergedTask.id, listId, revision: 1,
      expectedLocalBase: { baseETag: null, baseFields: null }, ...identity,
      attempt: {
        id: "merged-attempt", uid: mergedSide.uid, href: mergedSide.href,
        fields: { title: "Local title", notes: "Remote notes", start: "2026-12-30", due: "2027-01-02", completion: null },
        body: body("Local title"), baseETag: "\"remote-base\"", resultEtag: null,
      },
    });
    const mergedAck = await bindings.applyCaldavAck(db, {
      taskId: mergedTask.id, listId, attemptId: "merged-attempt", etag: "\"after-merged\"",
      fields: mergedAttempt.fields, ...identity,
    });
    const mergedTaskAfter = await read(db, "tasks", mergedTask.id);
    const mergedSideAfter = await read(db, "caldavTasks", mergedTask.id);

    const identityTask = makeTask("identity-task", listId, "Identity");
    const identitySide = await editTask(db, null, identityTask);
    const identityAttemptInput = {
      id: "identity-attempt", uid: identitySide.uid, href: identitySide.href,
      fields: { title: "Identity", notes: "", start: null, due: null, completion: null },
      body: body("Identity"), baseETag: null, resultEtag: null,
    };
    const localBase = { baseETag: null, baseFields: null };
    const attemptMissingIdentity = await capture(() => bindings.recordCaldavAttempt(db, {
      taskId: identityTask.id, listId, revision: 1, expectedLocalBase: localBase,
      attempt: identityAttemptInput,
    }));
    const attemptEmptyUsername = await capture(() => bindings.recordCaldavAttempt(db, {
      taskId: identityTask.id, listId, revision: 1, expectedLocalBase: localBase,
      principal: identity.principal, username: "", attempt: identityAttemptInput,
    }));
    const identityAttempt = await bindings.recordCaldavAttempt(db, {
      taskId: identityTask.id, listId, revision: 1, expectedLocalBase: localBase,
      ...identity, attempt: identityAttemptInput,
    });
    const ackMissingIdentity = await capture(() => bindings.applyCaldavAck(db, {
      taskId: identityTask.id, listId, attemptId: identityAttempt.id, etag: "\"identity-etag\"",
      fields: identityAttempt.fields,
    }));
    const ackEmptyUsername = await capture(() => bindings.applyCaldavAck(db, {
      taskId: identityTask.id, listId, attemptId: identityAttempt.id, etag: "\"identity-etag\"",
      fields: identityAttempt.fields, principal: identity.principal, username: "",
    }));
    const identityAck = await bindings.applyCaldavAck(db, {
      taskId: identityTask.id, listId, attemptId: identityAttempt.id, etag: "\"identity-etag\"",
      fields: identityAttempt.fields, ...identity,
    });

    const preserveTask = makeTask("preserve-done", listId, "Preserve done");
    preserveTask.done = "2026-01-02";
    const preserveSide = await editTask(db, null, preserveTask);
    const preserveAttempt = await bindings.recordCaldavAttempt(db, {
      taskId: preserveTask.id, listId, revision: 1, expectedLocalBase: localBase, ...identity,
      attempt: {
        id: "preserve-attempt", uid: preserveSide.uid, href: preserveSide.href,
        fields: { title: "Preserve done", notes: "", start: null, due: null, completion: preserveSide.completion },
        body: body("Preserve done"), baseETag: null, resultEtag: null,
      },
    });
    const preserveAck = await bindings.applyCaldavAck(db, {
      taskId: preserveTask.id, listId, attemptId: preserveAttempt.id, etag: "\"done-1\"",
      fields: preserveAttempt.fields, ...identity,
    });
    const preserveTaskAfter = await read(db, "tasks", preserveTask.id);
    const preserveSideAfter = await read(db, "caldavTasks", preserveTask.id);

    const deriveTask = makeTask("derive-done", listId, "Derive done");
    const deriveSide = await editTask(db, null, deriveTask);
    const deriveAttempt = await bindings.recordCaldavAttempt(db, {
      taskId: deriveTask.id, listId, revision: 1, expectedLocalBase: localBase, ...identity,
      attempt: {
        id: "derive-attempt", uid: deriveSide.uid, href: deriveSide.href,
        fields: {
          title: "Derive done", notes: "", start: null, due: null,
          completion: "2026-01-02T03:04:05Z",
        },
        body: body("Derive done"), baseETag: null, resultEtag: null,
      },
    });
    const deriveAck = await bindings.applyCaldavAck(db, {
      taskId: deriveTask.id, listId, attemptId: deriveAttempt.id, etag: "\"done-2\"",
      fields: deriveAttempt.fields, ...identity,
    });
    const deriveTaskAfter = await read(db, "tasks", deriveTask.id);
    const deriveSideAfter = await read(db, "caldavTasks", deriveTask.id);

    const clearTask = makeTask("clear-done", listId, "Clear done");
    clearTask.done = "2026-01-02";
    const clearSide = await editTask(db, null, clearTask);
    const clearAttempt = await bindings.recordCaldavAttempt(db, {
      taskId: clearTask.id, listId, revision: 1, expectedLocalBase: localBase, ...identity,
      attempt: {
        id: "clear-attempt", uid: clearSide.uid, href: clearSide.href,
        fields: { title: "Clear done", notes: "", start: null, due: null, completion: null },
        body: body("Clear done"), baseETag: null, resultEtag: null,
      },
    });
    await bindings.applyCaldavAck(db, {
      taskId: clearTask.id, listId, attemptId: clearAttempt.id, etag: "\"done-3\"",
      fields: clearAttempt.fields, ...identity,
    });
    const clearTaskAfter = await read(db, "tasks", clearTask.id);

    const orphanHref = "https://dav.example/cal/orphan/orphan-uid.ics";
    await put(db, "caldavTasks", {
      taskId: "orphan-task", listId: "unbound-list", uid: "orphan-uid", href: orphanHref,
      baseETag: null, baseFields: null, revision: 1, dirty: true, completion: null,
      attempt: {
        id: "orphan-attempt", revision: 1, uid: "orphan-uid", href: orphanHref,
        fields: { title: "Orphan", notes: "", start: null, due: null, completion: null },
        body: body("Orphan"), baseETag: null, resultEtag: null,
      },
      conflict: null,
    });
    const orphanAck = await capture(() => bindings.applyCaldavAck(db, {
      taskId: "orphan-task", listId: "unbound-list", attemptId: "orphan-attempt",
      etag: "\"orphan-etag\"", fields: { title: "Orphan", notes: "", start: null, due: null, completion: null },
    }));
    db.close();
    return {
      mergedAttempt, mergedAck, mergedTaskAfter, mergedSideAfter,
      attemptMissingIdentity, attemptEmptyUsername, identityAck,
      ackMissingIdentity, ackEmptyUsername,
      preserveSide, preserveAttempt, preserveAck, preserveTaskAfter, preserveSideAfter,
      deriveAttempt, deriveAck, deriveTaskAfter, deriveSideAfter,
      clearTaskAfter, orphanAck,
    };
  });

  assert.equal(result.mergedAttempt.baseETag, "\"remote-base\"");
  assert.equal(result.mergedAttempt.body.includes("SUMMARY:Local title"), true);
  assert.equal(result.mergedAck.applied, true);
  assert.equal(result.mergedTaskAfter.title, "Local title");
  assert.equal(result.mergedTaskAfter.notes, "Remote notes");
  assert.equal(result.mergedTaskAfter.start, "2026-12-30");
  assert.equal(result.mergedTaskAfter.due, "2027-01-02");
  assert.equal(result.mergedTaskAfter.done, null);
  assert.equal(result.mergedSideAfter.baseETag, "\"after-merged\"");
  assert.deepEqual(result.mergedSideAfter.baseFields, result.mergedAttempt.fields);
  assert.equal(result.mergedSideAfter.dirty, false);
  assert.equal(result.mergedSideAfter.attempt, null);

  assert.equal(result.attemptMissingIdentity.ok, false);
  assert.equal(result.attemptMissingIdentity.error.code, "account-mismatch");
  assert.equal(result.attemptEmptyUsername.ok, false);
  assert.equal(result.attemptEmptyUsername.error.code, "account-mismatch");
  assert.equal(result.ackMissingIdentity.ok, false);
  assert.equal(result.ackMissingIdentity.error.code, "account-mismatch");
  assert.equal(result.ackEmptyUsername.ok, false);
  assert.equal(result.ackEmptyUsername.error.code, "account-mismatch");
  assert.equal(result.identityAck.applied, true);

  assert.equal(result.preserveSide.completion, "2026-01-01T21:00:00Z");
  assert.equal(result.preserveAck.applied, true);
  assert.equal(result.preserveTaskAfter.done, "2026-01-02", "exact sidecar completion preserves local done verbatim");
  assert.equal(result.preserveSideAfter.completion, "2026-01-01T21:00:00Z");
  assert.equal(result.preserveSideAfter.dirty, false);

  assert.equal(result.deriveAck.applied, true);
  assert.equal(result.deriveTaskAfter.done, "2026-01-02T06:04", "UTC completion derives local minute in the browser timezone");
  assert.equal(result.deriveSideAfter.completion, "2026-01-02T03:04:05Z");
  assert.equal(result.deriveSideAfter.dirty, false);

  assert.equal(result.clearTaskAfter.done, null, "changed completion to open clears local done");

  assert.equal(result.orphanAck.ok, false, "ack checks binding even without supplied identity");
  assert.match(result.orphanAck.error.message, /not bound/i);
  await context.close();
  console.log("PASS ack applies verified merged fields atomically, converts completion locally, and enforces persisted identity");
}

async function testMergedAckPreservesNewerLocalEdit(browser, origin) {
  const context = await browser.newContext({ timezoneId: "Europe/Moscow" });
  const page = await setupPage(context, origin);
  const result = await page.evaluate(async () => {
    const { bindings, openV2, read, put, editTask, makeTask } = window.__cw;
    const { normalizeFields, reconcileVtodo } = await import("/caldav-merge.mjs");
    const db = await openV2("merged-ack-db");
    const collection = "https://dav.example/cal/merged-ack/";
    const created = await bindings.createCaldavBinding(db, {
      collection, name: "Merged ack",
    });
    const listId = created.list.id;
    const body = (title) => `BEGIN:VCALENDAR\r\nBEGIN:VTODO\r\nSUMMARY:${title}\r\nEND:VTODO\r\nEND:VCALENDAR\r\n`;
    const seedImported = async ({ id, uid, title, notes }) => {
      const task = makeTask(id, listId, title);
      task.notes = notes;
      const baseFields = { title, notes, start: null, due: null, completion: null };
      const href = `${collection}${uid}.ics`;
      await put(db, "tasks", task);
      await put(db, "order", { key: `task:${id}`, value: Date.now() });
      await put(db, "caldavTasks", {
        taskId: id, listId, uid, href,
        baseETag: '"base-etag"', baseFields, revision: 1, dirty: false,
        completion: null, attempt: null, conflict: null,
      });
      return { task, baseFields, href };
    };

    const mixed = await seedImported({ id: "mixed-task", uid: "mixed-uid", title: "Imported", notes: "Old" });
    const firstTask = { ...mixed.task, title: "First" };
    await editTask(db, mixed.task, firstTask);
    const mixedAttempt = await bindings.recordCaldavAttempt(db, {
      taskId: mixed.task.id, listId, revision: 2,
      expectedLocalBase: { baseETag: '"base-etag"', baseFields: mixed.baseFields },
      attempt: {
        id: "mixed-attempt", uid: "mixed-uid", href: mixed.href,
        fields: {
          title: "First", notes: "Remote", start: null, due: null,
          completion: "2026-01-02T03:04:05Z",
        },
        body: body("First"), baseETag: '"base-etag"', resultEtag: null,
      },
    });
    const secondTask = { ...firstTask, title: "Second" };
    const secondSidecar = await editTask(db, firstTask, secondTask);
    const mixedAck = await bindings.applyCaldavAck(db, {
      taskId: mixed.task.id, listId, attemptId: mixedAttempt.id,
      etag: '"after-merged"', fields: mixedAttempt.fields,
    });
    const mixedTaskAfter = await read(db, "tasks", mixed.task.id);
    const mixedSidecarAfter = await read(db, "caldavTasks", mixed.task.id);
    const nextLocal = normalizeFields({
      title: mixedTaskAfter.title,
      notes: mixedTaskAfter.notes,
      start: mixedTaskAfter.start ?? null,
      due: mixedTaskAfter.due ?? null,
      completion: mixedSidecarAfter.completion ?? null,
    });
    const nextPass = reconcileVtodo({
      base: mixedSidecarAfter.baseFields,
      local: nextLocal,
      remote: mixedSidecarAfter.baseFields,
    });

    const completion = await seedImported({ id: "completion-task", uid: "completion-uid", title: "Imported", notes: "Old" });
    const completionFirst = { ...completion.task, title: "First" };
    await editTask(db, completion.task, completionFirst);
    const completionAttempt = await bindings.recordCaldavAttempt(db, {
      taskId: completion.task.id, listId, revision: 2,
      expectedLocalBase: { baseETag: '"base-etag"', baseFields: completion.baseFields },
      attempt: {
        id: "completion-attempt", uid: "completion-uid", href: completion.href,
        fields: { title: "First", notes: "Remote", start: null, due: null, completion: null },
        body: body("First"), baseETag: '"base-etag"', resultEtag: null,
      },
    });
    const completedTask = { ...completionFirst, done: "2026-01-05T10:30" };
    const completedSidecar = await editTask(db, completionFirst, completedTask);
    const completionAck = await bindings.applyCaldavAck(db, {
      taskId: completion.task.id, listId, attemptId: completionAttempt.id,
      etag: '"after-completion"', fields: completionAttempt.fields,
    });
    const completionTaskAfter = await read(db, "tasks", completion.task.id);
    const completionSidecarAfter = await read(db, "caldavTasks", completion.task.id);

    const badTask = makeTask("bad-observed", listId, "Bad observed");
    const badBaseFields = { title: "Bad observed", notes: "", start: null, due: null, completion: null };
    const badAttemptFields = { title: "Bad observed", notes: "Remote", start: null, due: null, completion: null };
    const badHref = `${collection}bad-uid.ics`;
    const badSidecar = {
      taskId: "bad-observed", listId, uid: "bad-uid", href: badHref,
      baseETag: '"bad-base"', baseFields: badBaseFields, revision: 1, dirty: true,
      completion: null, conflict: null,
      attempt: {
        id: "bad-attempt", revision: 1, uid: "bad-uid", href: badHref,
        fields: badAttemptFields, body: body("Bad observed"), baseETag: '"bad-base"', resultEtag: null,
        observedLocalFields: { title: 7, notes: "", start: null, due: null, completion: null },
      },
    };
    await put(db, "tasks", badTask);
    await put(db, "caldavTasks", badSidecar);
    const badAck = await bindings.applyCaldavAck(db, {
      taskId: "bad-observed", listId, attemptId: "bad-attempt",
      etag: '"bad-after"', fields: badAttemptFields,
    });
    const badSidecarAfter = await read(db, "caldavTasks", "bad-observed");
    const badTaskAfter = await read(db, "tasks", "bad-observed");

    const malformed = await seedImported({ id: "malformed-task", uid: "malformed-uid", title: "Malformed", notes: "Old" });
    const malformedFirst = { ...malformed.task, title: "First" };
    await editTask(db, malformed.task, malformedFirst);
    const malformedAttempt = await bindings.recordCaldavAttempt(db, {
      taskId: malformed.task.id, listId, revision: 2,
      expectedLocalBase: { baseETag: '"base-etag"', baseFields: malformed.baseFields },
      attempt: {
        id: "malformed-attempt", uid: "malformed-uid", href: malformed.href,
        fields: { title: "First", notes: "Remote", start: null, due: null, completion: null },
        body: body("First"), baseETag: '"base-etag"', resultEtag: null,
      },
    });
    const malformedSidecarBefore = await read(db, "caldavTasks", malformed.task.id);
    const brokenTask = { ...malformedFirst, notes: 42 };
    await put(db, "tasks", brokenTask);
    const malformedAck = await bindings.applyCaldavAck(db, {
      taskId: malformed.task.id, listId, attemptId: malformedAttempt.id,
      etag: '"after-malformed"', fields: malformedAttempt.fields,
    });
    const malformedSidecarAfter = await read(db, "caldavTasks", malformed.task.id);
    const malformedTaskAfter = await read(db, "tasks", malformed.task.id);

    db.close();
    return {
      mixedAttempt, secondSidecar, mixedAck, mixedTaskAfter, mixedSidecarAfter,
      nextLocal, nextPass,
      completionAttempt, completedSidecar, completionAck, completionTaskAfter, completionSidecarAfter,
      badAck, badSidecar, badSidecarAfter, badTaskAfter,
      malformedAttempt, malformedSidecarBefore, malformedAck, malformedSidecarAfter, malformedTaskAfter,
    };
  });

  assert.deepEqual(result.mixedAttempt.observedLocalFields, {
    title: "First", notes: "Old", start: null, due: null, completion: null,
  }, "attempt records observed local fields, not the prior server baseline");
  assert.equal(result.secondSidecar.revision, 3);
  assert.equal(result.secondSidecar.dirty, true);
  assert.equal(result.secondSidecar.attempt.id, "mixed-attempt");
  assert.equal(result.mixedAck.applied, true);
  assert.equal(result.mixedTaskAfter.title, "Second", "newer local title stays pending");
  assert.equal(result.mixedTaskAfter.notes, "Remote", "verified remote-only notes survive a newer local edit");
  assert.equal(result.mixedTaskAfter.done, "2026-01-02T06:04", "verified remote completion is applied atomically with done");
  assert.equal(result.mixedSidecarAfter.baseETag, "\"after-merged\"");
  assert.deepEqual(result.mixedSidecarAfter.baseFields, {
    title: "First", notes: "Remote", start: null, due: null, completion: "2026-01-02T03:04:05Z",
  });
  assert.equal(result.mixedSidecarAfter.completion, "2026-01-02T03:04:05Z");
  assert.equal(result.mixedSidecarAfter.dirty, true);
  assert.equal(result.mixedSidecarAfter.attempt, null);
  assert.equal(result.mixedSidecarAfter.revision, 3);
  assert.deepEqual(result.nextLocal, {
    title: "Second", notes: "Remote", start: null, due: null, completion: "2026-01-02T03:04:05Z",
  });
  assert.equal(result.nextPass.status, "merged");
  assert.deepEqual(result.nextPass.fields, result.nextLocal, "next pass sends only the newer local title");
  assert.equal(result.nextPass.applyLocal, false);
  assert.equal(result.nextPass.writeRemote, "update");
  assert.deepEqual(result.nextPass.conflicts, []);

  assert.equal(result.completionAttempt.observedLocalFields.completion, null);
  assert.equal(result.completedSidecar.completion, "2026-01-05T07:30:00Z");
  assert.equal(result.completionAck.applied, true);
  assert.equal(result.completionTaskAfter.title, "First");
  assert.equal(result.completionTaskAfter.notes, "Remote");
  assert.equal(result.completionTaskAfter.done, "2026-01-05T10:30", "newer local completion stays atomic with done");
  assert.equal(result.completionSidecarAfter.completion, "2026-01-05T07:30:00Z");
  assert.equal(result.completionSidecarAfter.dirty, true);
  assert.deepEqual(result.completionSidecarAfter.baseFields, {
    title: "First", notes: "Remote", start: null, due: null, completion: null,
  });

  assert.equal(result.badAck.applied, false);
  assert.equal(result.badAck.reason, "malformed-state");
  assert.deepEqual(result.badSidecarAfter, result.badSidecar, "malformed attempt state is preserved without clearing");
  assert.equal(result.badTaskAfter.title, "Bad observed");
  assert.equal(result.malformedAck.applied, false);
  assert.equal(result.malformedAck.reason, "malformed-state");
  assert.deepEqual(result.malformedSidecarAfter, result.malformedSidecarBefore,
    "malformed local task state preserves the sidecar and pending attempt");
  assert.equal(result.malformedTaskAfter.notes, 42);

  await context.close();
  console.log("PASS ack three-way merges verified remote-only fields, keeps newer local edits pending, and refuses malformed state");
}

async function testTwoConnections(browser, origin) {
  const context = await browser.newContext();
  const pageA = await setupPage(context, origin);
  const pageB = await setupPage(context, origin);
  await pageA.evaluate(async () => { window.__db = await window.__cw.openV2("two-connections-db"); });
  await pageB.evaluate(async () => { window.__db = await window.__cw.openV2("two-connections-db"); });

  const [createA, createB] = await Promise.all([
    pageA.evaluate(async () => {
      try {
        const value = await window.__cw.bindings.createCaldavBinding(window.__db, {
          collection: "https://dav.example/cal/shared/", name: "Shared A",
        });
        return { ok: true, value };
      } catch (error) { return { ok: false, error: window.__cw.errorInfo(error) }; }
    }),
    pageB.evaluate(async () => {
      try {
        const value = await window.__cw.bindings.createCaldavBinding(window.__db, {
          collection: "https://dav.example/cal/shared", name: "Shared B",
        });
        return { ok: true, value };
      } catch (error) { return { ok: false, error: window.__cw.errorInfo(error) }; }
    }),
  ]);
  const outcomes = [createA, createB];
  assert.equal(outcomes.filter((entry) => entry.ok).length, 1, "exactly one connection creates the binding");
  assert.equal(outcomes.filter((entry) => !entry.ok).length, 1, "the other connection is rejected");
  const rejected = outcomes.find((entry) => !entry.ok);
  assert.equal(rejected.error.code, "duplicate-collection");
  const winner = outcomes.find((entry) => entry.ok).value;
  const listId = winner.binding.listId;

  const afterRace = await pageB.evaluate(async (listId) => {
    const { all } = window.__cw;
    return {
      bindings: await all(window.__db, "caldavBindings"),
      lists: await all(window.__db, "lists"),
      orders: await all(window.__db, "order"),
      listId,
    };
  }, listId);
  assert.equal(afterRace.bindings.length, 1);
  assert.equal(afterRace.bindings[0].listId, listId);
  const createdListIds = afterRace.lists.filter((row) => row.id !== "inbox").map((row) => row.id);
  assert.deepEqual(createdListIds, [listId], "duplicate cross-connection create leaves no orphan list");
  assert.equal(afterRace.orders.filter((row) => row.key.startsWith("list:") && row.key !== "list:inbox").length, 1);

  const sent = await pageA.evaluate(async (listId) => {
    const { editTask, makeTask, read, bindings } = window.__cw;
    const task = makeTask("cross-task", listId, "Sent title");
    const sidecar = await editTask(window.__db, null, task);
    const attempt = await bindings.recordCaldavAttempt(window.__db, {
      taskId: task.id, listId, revision: sidecar.revision,
      expectedLocalBase: { baseETag: null, baseFields: null },
      attempt: {
        id: "cross-attempt", uid: sidecar.uid, href: sidecar.href,
        fields: { title: "Sent title", notes: "", start: null, due: null, completion: null },
        body: "BEGIN:VCALENDAR\r\nBEGIN:VTODO\r\nSUMMARY:Sent title\r\nEND:VTODO\r\nEND:VCALENDAR\r\n",
        baseETag: null, resultEtag: null,
      },
    });
    return { task, sidecar, attempt, stored: await read(window.__db, "caldavTasks", task.id) };
  }, listId);
  assert.equal(sent.stored.attempt.id, "cross-attempt");

  const edited = await pageB.evaluate(async ({ task, listId }) => {
    const { editTask, read } = window.__cw;
    const next = { ...task, title: "Edited on second connection" };
    const sidecar = await editTask(window.__db, task, next);
    return { sidecar, task: await read(window.__db, "tasks", task.id) };
  }, { task: sent.task, listId });
  assert.equal(edited.sidecar.revision, 2);
  assert.equal(edited.sidecar.attempt.id, "cross-attempt");
  assert.equal(edited.task.title, "Edited on second connection");

  const ack = await pageA.evaluate(async ({ taskId, listId }) => {
    const { bindings, read } = window.__cw;
    const applied = await bindings.applyCaldavAck(window.__db, {
      taskId, listId, attemptId: "cross-attempt", etag: "\"cross-etag\"",
      fields: { title: "Sent title", notes: "", start: null, due: null, completion: null },
    });
    return { applied, sidecar: await read(window.__db, "caldavTasks", taskId), task: await read(window.__db, "tasks", taskId) };
  }, { taskId: sent.task.id, listId });
  assert.equal(ack.applied.applied, true);
  assert.equal(ack.sidecar.baseETag, "\"cross-etag\"");
  assert.equal(ack.sidecar.baseFields.title, "Sent title");
  assert.equal(ack.sidecar.attempt, null);
  assert.equal(ack.sidecar.dirty, true);
  assert.equal(ack.sidecar.revision, 2);
  assert.equal(ack.task.title, "Edited on second connection");

  const visibleFromB = await pageB.evaluate(async (taskId) => {
    const { read } = window.__cw;
    return {
      sidecar: await read(window.__db, "caldavTasks", taskId),
      task: await read(window.__db, "tasks", taskId),
    };
  }, sent.task.id);
  assert.deepEqual(visibleFromB.sidecar, ack.sidecar);
  assert.equal(visibleFromB.task.title, "Edited on second connection");
  await context.close();
  console.log("PASS two real IndexedDB connections serialize duplicate binding and ack-vs-concurrent-edit commits");
}

async function testActualAppV2(browser, origin) {
  const context = await browser.newContext();
  const page = await context.newPage();
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.goto(`${origin}/`, { waitUntil: "load" });
  await page.waitForFunction(() => document.documentElement.dataset.ready === "1", null, { timeout: 15000 });
  const result = await page.evaluate(async () => {
    const bindings = await import("/caldav-bindings.mjs");
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open("lists-offline", 2);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const created = await bindings.createCaldavBinding(db, {
      collection: "https://dav.example/cal/app-bound/", name: "App bound",
    });
    const read = (store, key) => new Promise((resolve, reject) => {
      const tx = db.transaction(store, "readonly");
      const request = tx.objectStore(store).get(key);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const stored = {
      binding: await read("caldavBindings", created.binding.listId),
      list: await read("lists", created.binding.listId),
      order: await read("order", `list:${created.binding.listId}`),
    };
    db.close();
    return { created, stored, version: db.version };
  });
  assert.equal(result.version, 2);
  assert.equal(result.stored.binding.collection, "https://dav.example/cal/app-bound/");
  assert.equal(result.stored.list.id, result.created.binding.listId);
  assert.equal(result.stored.list.name, "App bound");
  assert.equal(result.stored.order.key, `list:${result.created.binding.listId}`);
  await page.reload({ waitUntil: "load" });
  await page.waitForFunction(() => document.documentElement.dataset.ready === "1", null, { timeout: 15000 });
  const seesList = await page.locator("#lists").getByText("App bound", { exact: true }).count();
  assert.equal(seesList, 1, "actual app reads the dedicated bound list from v2 storage");
  await context.close();
  console.log("PASS helper works on the actual app version-2 IndexedDB schema and the app renders the new list");
}

async function main() {
  const started = await startServer();
  const origin = `http://localhost:${started.port}`;
  const browser = await chromium.launch({
    executablePath: chromiumPath, headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage", "--host-resolver-rules=MAP localhost 127.0.0.1"],
  });
  try {
    await testCreateAndDuplicate(browser, origin);
    await testSnapshotAndIdentity(browser, origin);
    await testAttemptAndAck(browser, origin);
    await testMergedApplyAndIdentity(browser, origin);
    await testMergedAckPreservesNewerLocalEdit(browser, origin);
    await testTwoConnections(browser, origin);
    await testActualAppV2(browser, origin);
    assert.deepEqual(pageErrors, []);
    console.log(`ALL CHECKS PASSED (local static requests=${started.requests.length})`);
  } finally {
    await browser.close();
    await new Promise((resolve) => started.server.close(resolve));
  }
}
main().catch((error) => {
  console.error("TEST FAILED:", error?.stack ?? String(error));
  process.exitCode = 1;
});
