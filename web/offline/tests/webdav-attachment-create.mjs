// Disposable Node checks for bounded new-attachment creation on an existing
// encrypted format-4 Lists WebDAV vault. Uses only the checked-in native
// fixture copied in memory and a loopback WebDAV stub; no fixture mutation.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  previewWebdavAttachmentCreate,
  applyWebdavAttachmentCreate,
  projectWebdavAttachmentTargets,
  assertWebdavAttachmentTaskNotBound,
  WebdavAttachmentCreateError,
  MAX_ATTACHMENT_BYTES,
} from "../webdav-attachment-create.mjs";
import { sealedLength, unlockSealedVault } from "../webdav-seal.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(__dirname, "fixtures", "webdav-encrypted");
const PLAINTEXT_FIXTURE = path.join(__dirname, "fixtures", "webdav", "vault");
const MANIFEST = JSON.parse(fs.readFileSync(path.join(FIXTURE, "manifest.json"), "utf8"));
const PASS = MANIFEST.passphrase;
const ENCRYPTED_FILES = new Map();
const walk = (directory, relative) => {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const rel = relative ? `${relative}/${entry.name}` : entry.name;
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) walk(full, rel);
    else ENCRYPTED_FILES.set(rel, fs.readFileSync(full));
  }
};
walk(path.join(FIXTURE, "vault"), "");
const PINNED = ENCRYPTED_FILES.get("lists/vault.json");
const HEADER = JSON.parse(PINNED.toString("utf8"));
const FORMAT2_PINNED = fs.readFileSync(path.join(PLAINTEXT_FIXTURE, "lists", "vault.json"));
assert.equal(HEADER.format, 4);
assert.equal(JSON.parse(FORMAT2_PINNED.toString("utf8")).format, 2);

const CREDENTIALS = { username: "probe", password: "attachment-create-secret-909" };
const EXPECTED_AUTH = `Basic ${Buffer.from(`${CREDENTIALS.username}:${CREDENTIALS.password}`).toString("base64")}`;
const LIST = "01a2a4ce-fe89-7480-b50d-ce2b59ab569a";
const TASK = "01a2a4ce-fe9d-75ab-998b-984baf5a2764";
const SUBTASK = "01a2a4ce-fe9b-75fe-8f58-a9fe6841843f";
const INBOX_TASK = "01a2a4ce-fe8e-7236-b4cd-abd1e0feb25b";
const FILE_BYTES = Buffer.from("browser-created attachment payload\n".repeat(4), "utf8");
const FILE = { name: "new-note.md", bytes: new Uint8Array(FILE_BYTES) };
const sha = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
const FILE_SHA = sha(FILE_BYTES);
const LOGICAL = `lists/blobs/${FILE_SHA.slice(0, 2)}/${FILE_SHA}`;
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HLC_RE = /^[0-9a-f]{12}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// Minimal XML DOM sufficient for webdav-read strict PROPFIND parsing in Node.
class XmlNode {
  constructor(namespaceURI, localName) {
    this.namespaceURI = namespaceURI;
    this.localName = localName;
    this.children = [];
    this._text = "";
  }
  get textContent() {
    return this._text + this.children.map((child) => child.textContent).join("");
  }
}
function decodeXml(text) {
  return text
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"").replace(/&amp;/g, "&");
}
class MiniDOMParser {
  parseFromString(xml) {
    const root = new XmlNode("", "#document");
    const stack = [root];
    const tokens = xml.match(/<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<[^>]+>|[^<]+/g) ?? [];
    for (const token of tokens) {
      if (token.startsWith("<?") || token.startsWith("<!--")) continue;
      if (token.startsWith("</")) {
        stack.pop();
        continue;
      }
      if (token.startsWith("<")) {
        const selfClosing = token.endsWith("/>");
        const inner = token.slice(1, selfClosing ? -2 : -1).trim();
        const name = inner.split(/\s+/)[0];
        const colon = name.indexOf(":");
        const prefix = colon < 0 ? "" : name.slice(0, colon);
        const localName = colon < 0 ? name : name.slice(colon + 1);
        const namespaceURI = prefix === "D" ? "DAV:" : "";
        const node = new XmlNode(namespaceURI, localName);
        stack[stack.length - 1].children.push(node);
        if (!selfClosing) stack.push(node);
      } else {
        stack[stack.length - 1]._text += decodeXml(token);
      }
    }
    const documentElement = root.children[0] ?? null;
    const all = [];
    const visit = (node) => {
      for (const child of node.children) {
        all.push(child);
        visit(child);
      }
    };
    visit(root);
    return {
      documentElement,
      getElementsByTagNameNS(namespaceURI, localName) {
        return all.filter((node) => (namespaceURI === "*" || node.namespaceURI === namespaceURI)
          && (localName === "*" || node.localName === localName));
      },
    };
  }
}
globalThis.DOMParser = MiniDOMParser;
if (!globalThis.navigator?.locks) {
  Object.defineProperty(globalThis, "navigator", {
    value: { locks: { request: (_name, _options, work) => work({}) } },
    configurable: true,
  });
}

// Minimal in-memory IndexedDB sufficient for the module's staged-receipt store
// so Node tests can exercise durable reload behavior without a browser.
function installIndexedDbShim() {
  const databases = new Map();
  const clone = (value) => (typeof structuredClone === "function"
    ? structuredClone(value) : JSON.parse(JSON.stringify(value)));
  const later = (fn) => queueMicrotask(fn);
  const makeRequest = () => ({
    result: undefined, error: null,
    onsuccess: null, onerror: null, onupgradeneeded: null, onblocked: null,
  });
  function createDb(entry) {
    const objectStoreNames = {
      contains: (name) => entry.stores.has(name),
      get length() { return entry.stores.size; },
      [Symbol.iterator]: () => entry.stores.keys(),
    };
    return {
      name: entry.name,
      version: entry.version,
      objectStoreNames,
      createObjectStore(name, options = {}) {
        if (entry.stores.has(name)) throw new Error("ConstraintError");
        entry.stores.set(name, { keyPath: options.keyPath ?? null, data: new Map() });
        return { name };
      },
      transaction(storeNames, mode = "readonly") {
        const names = Array.isArray(storeNames) ? storeNames : [storeNames];
        for (const name of names) {
          if (!entry.stores.has(name)) throw new Error("NotFoundError");
        }
        const tx = { oncomplete: null, onerror: null, onabort: null, error: null };
        let pending = 0;
        let failed = false;
        const maybeComplete = () => {
          if (pending !== 0 || failed) return;
          later(() => { if (!failed) tx.oncomplete?.({ target: tx }); });
        };
        const run = (work) => {
          const request = makeRequest();
          pending += 1;
          later(() => {
            try {
              request.result = work();
              request.onsuccess?.({ target: request });
            } catch (error) {
              request.error = error;
              failed = true;
              tx.error = error;
              request.onerror?.({ target: request });
              tx.onerror?.({ target: tx });
            }
            pending -= 1;
            maybeComplete();
          });
          return request;
        };
        tx.objectStore = (name) => {
          const meta = entry.stores.get(name);
          if (!meta) throw new Error("NotFoundError");
          if (mode !== "readonly" && mode !== "readwrite") throw new Error("InvalidAccessError");
          return {
            getAll: () => run(() => [...meta.data.values()].map(clone)),
            get: (key) => run(() => (meta.data.has(key) ? clone(meta.data.get(key)) : undefined)),
            put: (value) => run(() => {
              const key = meta.keyPath ? value[meta.keyPath] : undefined;
              if (key === undefined || key === null) throw new Error("DataError");
              meta.data.set(key, clone(value));
              return key;
            }),
            delete: (key) => run(() => { meta.data.delete(key); }),
          };
        };
        return tx;
      },
      close() {},
    };
  }
  return {
    async databases() {
      return [...databases.values()].map((entry) => ({ name: entry.name, version: entry.version }));
    },
    open(name, version) {
      const request = makeRequest();
      later(() => {
        let entry = databases.get(name);
        const requested = version === undefined ? 1 : version;
        let upgrade = false;
        if (!entry) {
          entry = { name, version: requested, stores: new Map() };
          databases.set(name, entry);
          upgrade = true;
        } else if (requested > entry.version) {
          entry.version = requested;
          upgrade = true;
        } else if (requested < entry.version) {
          request.error = new Error("VersionError");
          request.onerror?.({ target: request });
          return;
        }
        const db = createDb(entry);
        request.result = db;
        try {
          if (upgrade) request.onupgradeneeded?.({ target: request, result: db });
          request.onsuccess?.({ target: request });
        } catch (error) {
          request.error = error;
          request.onerror?.({ target: request });
        }
      });
      return request;
    },
    deleteDatabase(name) {
      const request = makeRequest();
      later(() => {
        databases.delete(name);
        request.onsuccess?.({ target: request });
      });
      return request;
    },
  };
}
globalThis.indexedDB = installIndexedDbShim();

function listingXml(collectionPath, names) {
  const escape = (text) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const entry = (href, collection) => `<D:response><D:href>${escape(href)}</D:href>`
    + "<D:propstat><D:prop><D:resourcetype>"
    + (collection ? "<D:collection/>" : "")
    + "</D:resourcetype></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>";
  return `<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">`
    + entry(collectionPath, true)
    + names.map((name) => entry(`${collectionPath}${encodeURIComponent(name)}`, false)).join("")
    + "</D:multistatus>";
}

const BLOB_RE = /^lists\/blobs\/([0-9a-f]{2})\/([0-9a-f]{64})$/;
const LOG_RE = /^lists\/log\/[0-9a-f]{12}-\d{10}\.jsonl$/;

async function startFixture(config = {}) {
  const files = new Map([...ENCRYPTED_FILES].map(([key, value]) => [key, Buffer.from(value)]));
  const state = {
    files,
    vault: Buffer.from(PINNED),
    folders: new Set(["lists", "lists/log", "lists/snap"]),
    requests: [],
    hiddenGet: new Set(),
    hiddenListing: new Set(),
    hook: { ...(config.hook ?? {}) },
  };
  const server = http.createServer(async (req, res) => {
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.byteLength;
        if (size > 4 * 1024 * 1024) { req.destroy(); return; }
        chunks.push(chunk);
      }
      const body = Buffer.concat(chunks);
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const pathname = url.pathname;
      const record = {
        method: req.method, path: pathname, headers: { ...req.headers }, body: Buffer.from(body),
      };
      if (!pathname.startsWith("/dav/")) {
        res.writeHead(404, { Connection: "close" });
        res.end();
        return;
      }
      const rel = pathname.slice("/dav/".length);
      record.rel = rel;
      state.requests.push(record);
      const respond = (status, headers = {}, payload = Buffer.alloc(0)) => {
        if (res.writableEnded || res.destroyed) return;
        res.writeHead(status, { Connection: "close", "Cache-Control": "no-store", ...headers });
        res.end(payload);
      };
      if (req.method === "GET" && rel === "lists/vault.json") {
        return respond(200, { "Content-Type": "application/json" }, state.vault);
      }
      if (req.method === "GET" && rel) {
        if (state.hiddenGet.has(rel) || !state.files.has(rel)) return respond(404);
        return respond(200, { "Content-Type": "application/octet-stream" }, state.files.get(rel));
      }
      if (req.method === "PROPFIND") {
        const match = /^lists\/(log|snap)\/$/.exec(rel);
        if (!match) return respond(404);
        const collection = rel;
        const names = [];
        for (const key of state.files.keys()) {
          if (state.hiddenListing.has(key)) continue;
          if (!key.startsWith(collection)) continue;
          const rest = key.slice(collection.length);
          if (!rest || rest.includes("/")) continue;
          names.push(rest);
        }
        names.sort();
        if (!names.length) return respond(404);
        return respond(207, { "Content-Type": "application/xml; charset=utf-8" },
          Buffer.from(listingXml(`/dav/${collection}`, names)));
      }
      if (req.method === "MKCOL") {
        if (!rel.endsWith("/")) return respond(405);
        const folder = rel.slice(0, -1);
        if (state.hook.mkcolStatus) return respond(state.hook.mkcolStatus);
        if (!/^lists\/blobs(?:\/[0-9a-f]{2})?$/.test(folder)) return respond(403);
        const parent = folder.split("/").slice(0, -1).join("/");
        if (!state.folders.has(parent)) return respond(409);
        if (state.folders.has(folder)) return respond(405);
        state.folders.add(folder);
        return respond(201);
      }
      if (req.method === "PUT" && BLOB_RE.test(rel)) {
        const parent = rel.split("/").slice(0, -1).join("/");
        if (!state.folders.has(parent)) {
          if (state.hook.vaultAfterMissingFolder) {
            state.vault = Buffer.from(state.hook.vaultAfterMissingFolder);
            state.hook.vaultAfterMissingFolder = null;
          }
          return respond(404);
        }
        if (state.hook.lostBlobResponse) {
          state.hook.lostBlobResponse = false;
          if (req.headers["if-none-match"] !== "*") return respond(428);
          if (state.files.has(rel)) return respond(412);
          state.files.set(rel, Buffer.from(body));
          req.socket.destroy();
          return;
        }
        if (state.hook.corruptBlobAfterStore) {
          state.hook.corruptBlobAfterStore = false;
          if (req.headers["if-none-match"] !== "*") return respond(428);
          if (state.files.has(rel)) return respond(412);
          const damaged = Buffer.from(body);
          damaged[damaged.length - 1] ^= 1;
          state.files.set(rel, damaged);
          return respond(201);
        }
        if (req.headers["if-none-match"] !== "*") return respond(428);
        if (state.files.has(rel)) return respond(412);
        state.files.set(rel, Buffer.from(body));
        return respond(201);
      }
      if (req.method === "PUT" && LOG_RE.test(rel)) {
        if (state.hook.dropLogBeforeStore) {
          state.hook.dropLogBeforeStore = false;
          req.socket.destroy();
          return;
        }
        if (req.headers["if-none-match"] !== "*") return respond(428);
        if (state.files.has(rel)) return respond(412);
        state.files.set(rel, Buffer.from(body));
        if (state.hook.hideLogListingAfterPut) {
          state.hook.hideLogListingAfterPut = false;
          state.hiddenListing.add(rel);
        }
        if (state.hook.lostLogResponse) {
          state.hook.lostLogResponse = false;
          req.socket.destroy();
          return;
        }
        return respond(201);
      }
      return respond(405);
    } catch {
      if (!res.headersSent && !res.destroyed) {
        try { res.writeHead(500, { Connection: "close" }); res.end(); } catch { /* closed */ }
      }
    }
  });
  server.on("clientError", () => {});
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    origin,
    endpoint: `${origin}/dav/`,
    state,
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
async function withFixture(config, fn) {
  const fixture = await startFixture(config);
  try { return await fn(fixture); } finally { await fixture.close(); }
}

const previewOptions = (fixture, extra = {}) => ({
  endpoint: fixture.endpoint,
  ...CREDENTIALS,
  passphrase: PASS,
  vaultHeader: PINNED,
  listId: LIST,
  taskId: TASK,
  file: FILE,
  ...extra,
});
const applyOptions = (fixture, extra = {}) => ({
  endpoint: fixture.endpoint,
  ...CREDENTIALS,
  passphrase: PASS,
  file: FILE,
  ...extra,
});
const previewCall = (fixture, extra = {}) => previewWebdavAttachmentCreate(previewOptions(fixture, extra));
const applyCall = (fixture, preview, extra = {}) => applyWebdavAttachmentCreate(applyOptions(fixture, extra), preview);
const assertNoSecret = (value, label) => {
  const text = JSON.stringify(value);
  assert.equal(text.includes(PASS), false, `${label}: passphrase leaked`);
  assert.equal(text.includes(CREDENTIALS.password), false, `${label}: password leaked`);
  assert.equal(text.includes(`"key"`), false, `${label}: wrapped key leaked`);
};
const filesSnapshot = (fixture) => new Map([...fixture.state.files].map(([key, value]) => [key, Buffer.from(value)]));
async function readStagedRows() {
  const databases = await indexedDB.databases();
  if (!databases.some((entry) => entry.name === "lists-browser-attachment-staged")) {
    return { present: false, rows: [], serialized: "[]" };
  }
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open("lists-browser-attachment-staged");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("open failed"));
  });
  try {
    const rows = await new Promise((resolve, reject) => {
      const tx = db.transaction("staged", "readonly");
      const request = tx.objectStore("staged").getAll();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error("read failed"));
    });
    return { present: true, rows, serialized: JSON.stringify(rows) };
  } finally {
    db.close();
  }
}
async function writeStagedRow(row) {
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open("lists-browser-attachment-staged", 1);
    request.onupgradeneeded = () => {
      const upgraded = request.result;
      if (!upgraded.objectStoreNames.contains("staged")) {
        upgraded.createObjectStore("staged", { keyPath: "scope" });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("open failed"));
  });
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction("staged", "readwrite");
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error("write failed"));
      tx.objectStore("staged").put(row);
    });
  } finally {
    db.close();
  }
}
function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value).sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
}
function stagedContentPayload(record) {
  return {
    version: record.version,
    scope: record.scope,
    endpoint: record.endpoint,
    account: record.account,
    vaultId: record.vaultId,
    format: record.format,
    listId: record.listId,
    taskId: record.taskId,
    attachmentId: record.attachmentId,
    name: record.name,
    mime: record.mime,
    size: record.size,
    sha256: record.sha256,
    headerSha256: record.headerSha256,
    taskWitnessDigest: record.taskWitnessDigest,
    path: record.path,
    device: record.device,
    seq: record.seq,
    changes: record.changes,
  };
}
const stagedContentDigest = (record) => sha(canonicalJson(stagedContentPayload(record)));

function registerMap(rows) {
  const map = new Map();
  for (const [kind, id, field, value, stamp] of rows) {
    map.set(`${kind}\u0000${id}\u0000${field}`, { kind, id, field, value, stamp });
  }
  return map;
}
function parseLogBatch(plaintext) {
  const text = Buffer.from(plaintext).toString("utf8");
  assert.equal(text.endsWith("\n"), true);
  const lines = text.slice(0, -1).split("\n");
  assert.equal(lines.length, 6);
  const header = JSON.parse(lines[0]);
  assert.equal(header.v, 2);
  assert.equal(header.seq, 1);
  assert.equal(header.count, 5);
  assert.match(header.device, /^[0-9a-f]{12}$/);
  const changes = lines.slice(1).map((line) => JSON.parse(line));
  for (const change of changes) {
    assert.equal(change.k, "attachment");
    assert.match(change.t, HLC_RE);
  }
  return { header, changes };
}

async function main() {
  assert.equal(MAX_ATTACHMENT_BYTES, 32 * 1024 * 1024);

  // Pure native target projection: live non-subtasks including projects and
  // the implicit inbox; subtasks/deleted tasks/malformed tasks are excluded.
  {
    const registers = registerMap([
      ["list", "L", "name", "List", "000001e00000-0000-aaaaaaaaaaaa"],
      ["task", "t1", "list", "L", "000001e00000-0001-aaaaaaaaaaaa"],
      ["task", "t1", "title", "Alpha", "000001e00000-0002-aaaaaaaaaaaa"],
      ["task", "t2", "list", "L", "000001e00000-0003-aaaaaaaaaaaa"],
      ["task", "t2", "title", "Beta", "000001e00000-0004-aaaaaaaaaaaa"],
      ["task", "t2", "parent", "t1", "000001e00000-0005-aaaaaaaaaaaa"],
      ["task", "p1", "list", "L", "000001e00000-0006-aaaaaaaaaaaa"],
      ["task", "p1", "title", "Project", "000001e00000-0007-aaaaaaaaaaaa"],
      ["task", "p1", "project", true, "000001e00000-0008-aaaaaaaaaaaa"],
      ["task", "c1", "list", "L", "000001e00000-0009-aaaaaaaaaaaa"],
      ["task", "c1", "title", "Child of project", "000001e00000-000a-aaaaaaaaaaaa"],
      ["task", "c1", "parent", "p1", "000001e00000-000b-aaaaaaaaaaaa"],
      ["task", "d1", "list", "L", "000001e00000-000c-aaaaaaaaaaaa"],
      ["task", "d1", "title", "Deleted", "000001e00000-000d-aaaaaaaaaaaa"],
      ["task", "d1", "deleted", true, "000001e00000-000e-aaaaaaaaaaaa"],
      ["task", "i1", "title", "Inbox task", "000001e00000-000f-aaaaaaaaaaaa"],
    ]);
    const listProjection = projectWebdavAttachmentTargets(registers, { listId: "L" });
    assert.deepEqual(listProjection.tasks.map((task) => task.id), ["t1", "c1", "p1"]);
    assert.deepEqual(listProjection.skipped.find((task) => task.id === "t2").reasons, ["subtask"]);
    assert.ok(listProjection.skipped.find((task) => task.id === "d1").reasons.includes("deleted"));
    const inboxProjection = projectWebdavAttachmentTargets(registers, { listId: "inbox" });
    assert.deepEqual(inboxProjection.tasks.map((task) => task.id), ["i1"]);
  }

  // Bound-task local guard: an active sidecar or any pending outbox batch for
  // the selected remote task/endpoint/vault refuses new attachments, while
  // unrelated tasks, lists, endpoints and inactive sidecars without pending
  // edits remain allowed. No writes are issued by the guard itself.
  {
    const dbName = "lists-offline-attachment-guard-test";
    const open = (version, upgrade) => new Promise((resolve, reject) => {
      const request = indexedDB.open(dbName, version);
      if (upgrade) {
        request.onupgradeneeded = () => {
          const db = request.result;
          for (const name of ["webdavBindings", "webdavTasks", "webdavOutbox", "webdavAcks"]) {
            if (!db.objectStoreNames.contains(name)) {
              db.createObjectStore(name, { keyPath: name === "webdavBindings" ? "listId" : name === "webdavTasks" ? "taskId" : "path" });
            }
          }
        };
      }
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error("open failed"));
    });
    const db = await open(1, true);
    const putAll = async (entries) => {
      const names = Object.keys(entries);
      await new Promise((resolve, reject) => {
        const tx = db.transaction(names, "readwrite");
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error || new Error("write failed"));
        for (const [name, rows] of Object.entries(entries)) {
          for (const row of rows) tx.objectStore(name).put(row);
        }
      });
    };
    try {
      const endpoint = "https://dav.example/root/";
      const binding = {
        listId: "local-bound", endpoint, vaultId: "vault-bound",
        remoteListId: LIST, device: "abcdef123456", seq: 2,
      };
      const sidecar = {
        taskId: "local-task", listId: "local-bound", remoteId: TASK,
        remoteTask: { remoteId: TASK, title: "Target", notes: "", eligible: true, reasons: [], registers: {} },
      };
      const batch = (changes) => new TextEncoder().encode(
        `${JSON.stringify({ v: 2, device: "abcdef123456", seq: 2, count: changes.length })}\n`
        + `${changes.map((change) => JSON.stringify(change)).join("\n")}\n`,
      );
      await putAll({
        webdavBindings: [binding],
        webdavTasks: [sidecar],
        webdavOutbox: [],
        webdavAcks: [],
      });
      const guardOptions = { endpoint, vaultId: "vault-bound", listId: LIST, taskId: TASK };
      await assert.rejects(
        () => assertWebdavAttachmentTaskNotBound(db, guardOptions),
        (error) => error instanceof WebdavAttachmentCreateError && error.code === "bound-attachment",
      );
      // Unrelated task, list, vault or endpoint is not gated.
      const allowed = [
        { ...guardOptions, taskId: "another-remote-task" },
        { ...guardOptions, listId: "another-list" },
        { ...guardOptions, vaultId: "another-vault" },
        { ...guardOptions, endpoint: "https://dav.example/other/" },
      ];
      for (const options of allowed) {
        await assert.doesNotReject(() => assertWebdavAttachmentTaskNotBound(db, options));
      }

      // An inactive sidecar with a pending batch still gates that task.
      await putAll({
        webdavTasks: [{ ...sidecar, inactive: true }],
        webdavOutbox: [{
          path: "lists/log/abcdef123456-0000000002.jsonl",
          listId: "local-bound", device: "abcdef123456", seq: 2,
          count: 1,
          bytes: batch([{ k: "task", i: TASK, f: "title", v: "Pending edit", t: "01a2a4ce0000-0001-abcdef123456" }]),
        }],
      });
      await assert.rejects(
        () => assertWebdavAttachmentTaskNotBound(db, guardOptions),
        (error) => error instanceof WebdavAttachmentCreateError && error.code === "bound-attachment",
      );
      // The same task in another list's pending batch is not this binding.
      await assert.doesNotReject(() =>
        assertWebdavAttachmentTaskNotBound(db, { ...guardOptions, taskId: "another-remote-task" }));

      // An acknowledged batch is no longer pending; a task without an active
      // sidecar may receive a new attachment.
      await putAll({
        webdavAcks: [{
          path: "lists/log/abcdef123456-0000000002.jsonl",
          listId: "local-bound", device: "abcdef123456", seq: 2, byteLength: 1,
        }],
      });
      await assert.doesNotReject(() => assertWebdavAttachmentTaskNotBound(db, guardOptions));
    } finally {
      db.close();
      await new Promise((resolve) => {
        const request = indexedDB.deleteDatabase(dbName);
        request.onsuccess = () => resolve();
        request.onerror = () => resolve();
        request.onblocked = () => resolve();
      });
    }
  }

  // Read-only preview: deterministic UUID, exact native metadata, no writes.
  await withFixture({}, async (fixture) => {
    const before = filesSnapshot(fixture);
    const preview = await previewCall(fixture);
    assert.deepEqual(Object.keys(preview).sort(), [
      "attachmentId", "format", "listId", "mime", "name", "sha256", "size",
      "state", "taskId", "taskTitle", "vaultId",
    ]);
    assert.equal(preview.state, "ready");
    assert.equal(preview.vaultId, HEADER.vault);
    assert.equal(preview.format, 4);
    assert.equal(preview.listId, LIST);
    assert.equal(preview.taskId, TASK);
    assert.equal(preview.taskTitle, "Call electrician about outlets");
    assert.equal(preview.name, "new-note.md");
    assert.equal(preview.mime, "text/plain");
    assert.equal(preview.size, FILE_BYTES.length);
    assert.equal(preview.sha256, FILE_SHA);
    assert.match(preview.attachmentId, UUID_V4_RE);
    assertNoSecret(preview, "preview");
    assert.ok(fixture.state.requests.every((item) => ["GET", "PROPFIND"].includes(item.method)));
    assert.ok(fixture.state.requests.every((item) => item.headers.authorization === EXPECTED_AUTH));
    assert.deepEqual(fixture.state.files, before);
    const repeat = await previewCall(fixture);
    assert.equal(repeat.attachmentId, preview.attachmentId);
    assert.equal(repeat.state, "ready");
    assert.deepEqual(fixture.state.files, before);
    assert.deepEqual(await indexedDB.databases(), [], "preview must not create staged receipt storage");
  });

  // A browser that cannot enumerate IndexedDB databases must block preview and
  // apply rather than assume no staged receipt exists; neither may create
  // storage or send writes while blocked.
  await withFixture({}, async (fixture) => {
    const original = globalThis.indexedDB;
    const preview = await previewCall(fixture);
    const before = filesSnapshot(fixture);
    try {
      globalThis.indexedDB = { ...original, databases: undefined };
      await assert.rejects(() => previewCall(fixture),
        (error) => error.code === "staged-store-unavailable");
      assert.equal(fixture.state.requests.filter((item) => !["GET", "PROPFIND"].includes(item.method)).length, 0,
        "blocked preview sends no writes");
      const blocked = await applyCall(fixture, preview);
      assert.equal(blocked.state, "failed", JSON.stringify(blocked));
      assert.equal(blocked.reason, "staged-store-unavailable");
      assert.equal(fixture.state.requests.filter((item) => !["GET", "PROPFIND"].includes(item.method)).length, 0,
        "blocked apply sends no writes");
      assert.deepEqual(fixture.state.files, before);
      assert.deepEqual(await original.databases(), [],
        "blocked preview/apply must not create IndexedDB storage");
    } finally {
      globalThis.indexedDB = original;
    }
    const restored = await previewCall(fixture);
    assert.equal(restored.state, "ready");
    assert.deepEqual(await original.databases(), []);
  });

  // A caller-supplied local guard runs before any remote write on preview and
  // apply; a refusal leaves the vault and staged receipts untouched.
  await withFixture({}, async (fixture) => {
    const before = filesSnapshot(fixture);
    const blockedGuard = async () => {
      throw Object.assign(new Error("Task is bound with active edits."), { code: "bound-attachment" });
    };
    await assert.rejects(
      () => previewCall(fixture, { guard: blockedGuard }),
      (error) => error instanceof WebdavAttachmentCreateError && error.code === "bound-attachment",
    );
    assert.deepEqual(fixture.state.files, before);
    assert.deepEqual(fixture.state.requests.filter((item) => !["GET", "PROPFIND"].includes(item.method)), []);
    assert.deepEqual(await indexedDB.databases(), []);
    const preview = await previewCall(fixture);
    const blocked = await applyCall(fixture, preview, { guard: blockedGuard });
    assert.equal(blocked.state, "failed", JSON.stringify(blocked));
    assert.equal(blocked.reason, "bound-attachment");
    assert.deepEqual(fixture.state.files, before);
    assert.equal(fixture.state.requests.filter((item) => !["GET", "PROPFIND"].includes(item.method)).length, 0);
    assert.equal((await readStagedRows()).present, false);
    await assert.rejects(
      () => previewCall(fixture, { guard: "not-a-function" }),
      (error) => error instanceof WebdavAttachmentCreateError && error.code === "invalid-selection",
    );
  });

  // Ordinary 201 plus exact GET readback must still be followed by a fresh
  // pinned listing of the exact staged journal before the receipt is cleared;
  // when listing is hidden, the receipt survives reload and blocks a new path.
  await withFixture({ hook: { hideLogListingAfterPut: true } }, async (fixture) => {
    const preview = await previewCall(fixture);
    const before = new Set(fixture.state.files.keys());
    const result = await applyCall(fixture, preview);
    assert.equal(result.state, "pending", JSON.stringify(result));
    assert.equal(result.phase, "metadata");
    assert.equal(result.reason, "not-listed");
    assert.equal(result.requiresConfirmation, true);
    const addedLogs = [...fixture.state.files.keys()]
      .filter((key) => key.startsWith("lists/log/") && !before.has(key));
    assert.equal(addedLogs.length, 1);
    const stagedPath = addedLogs[0];
    assert.equal(result.path, stagedPath);
    assert.deepEqual((await readStagedRows()).rows.map((row) => row.path), [stagedPath],
      "201 acknowledgement retains receipt until a fresh pinned listing confirms it");
    assert.equal(fixture.state.requests
      .filter((item) => item.method === "PUT" && LOG_RE.test(item.rel)).length, 1);

    // Hidden before reload: the exact staged path is still recovered, never
    // replaced by a newly generated journal path.
    fixture.state.hiddenGet.add(stagedPath);
    const reloaded = await import("../webdav-attachment-create.mjs?reload-attachment-stage=201");
    const reloadOptions = (extra = {}) => ({
      endpoint: fixture.endpoint, ...CREDENTIALS, passphrase: PASS, file: FILE, ...extra,
    });
    const afterReload = await reloaded.previewWebdavAttachmentCreate({
      ...reloadOptions(), vaultHeader: PINNED, listId: LIST, taskId: TASK,
    });
    assert.equal(afterReload.state, "ready");
    const retry = await reloaded.applyWebdavAttachmentCreate(reloadOptions(), afterReload);
    assert.equal(retry.state, "pending", JSON.stringify(retry));
    assert.equal(retry.path, stagedPath);
    const logPuts = fixture.state.requests
      .filter((item) => item.method === "PUT" && LOG_RE.test(item.rel));
    assert.equal(logPuts.length, 2);
    assert.ok(logPuts.every((item) => item.rel === stagedPath),
      "reload retry keeps the exact staged journal path");
    assert.equal([...fixture.state.files.keys()]
      .filter((key) => key.startsWith("lists/log/") && !before.has(key)).length, 1);

    fixture.state.hiddenGet.delete(stagedPath);
    fixture.state.hiddenListing.delete(stagedPath);
    const recoveredPreview = await reloaded.previewWebdavAttachmentCreate({
      ...reloadOptions(), vaultHeader: PINNED, listId: LIST, taskId: TASK,
    });
    assert.equal(recoveredPreview.state, "ready",
      "existing matching record plus stagedMatch keeps preview confirmable");
    const done = await reloaded.applyWebdavAttachmentCreate(reloadOptions(), recoveredPreview);
    assert.equal(done.state, "already", JSON.stringify(done));
    assert.equal(done.path, stagedPath);
    assert.equal(done.readback, true);
    assert.equal((await readStagedRows()).present, false);
  });

  // Successful create: blob folder via WebDAV MKCOL, sealed blob before the
  // exact five native attachment registers; no task changes.
  await withFixture({}, async (fixture) => {
    const original = filesSnapshot(fixture);
    const preview = await previewCall(fixture);
    const requestsBeforeApply = fixture.state.requests.length;
    const result = await applyCall(fixture, preview);
    assert.equal(result.state, "created", JSON.stringify(result));
    assert.equal(result.written, true);
    assert.equal(result.httpStatus, 201);
    assert.equal(result.readback, true);
    assert.equal(result.verifiedBytes, FILE_BYTES.length);
    assert.deepEqual(result.attachment, {
      id: preview.attachmentId, task: TASK, name: "new-note.md", mime: "text/plain",
      size: FILE_BYTES.length, sha256: FILE_SHA,
    });
    assert.match(result.path, /^lists\/log\/[0-9a-f]{12}-0000000001\.jsonl$/);
    assertNoSecret(result, "create result");
    const applyRequests = fixture.state.requests.slice(requestsBeforeApply);
    const mkcol = applyRequests.filter((item) => item.method === "MKCOL");
    const context = await unlockSealedVault(PASS, HEADER.vault, HEADER);
    const hidden = await context.blobName(FILE_SHA);
    const physical = await context.physicalPath(LOGICAL);
    assert.equal(physical, `lists/blobs/${hidden.slice(0, 2)}/${hidden}`);
    assert.ok(physical !== LOGICAL);
    assert.deepEqual(mkcol.map((item) => item.rel), [
      "lists/blobs/", `lists/blobs/${hidden.slice(0, 2)}/`,
    ]);
    for (const item of mkcol) assert.equal(item.headers.authorization, EXPECTED_AUTH);
    const puts = applyRequests.filter((item) => item.method === "PUT");
    assert.ok(puts.every((item) => item.headers["if-none-match"] === "*"));
    const blobPuts = puts.filter((item) => item.rel === physical
      && item.body.length === sealedLength(FILE_BYTES.length));
    assert.equal(blobPuts.length, 2, "first blob PUT sees the missing physical folder, then retry stores it");
    const blobPut = blobPuts[blobPuts.length - 1];
    const logPut = puts.find((item) => item.rel === result.path);
    assert.ok(blobPut && logPut);
    assert.ok(applyRequests.indexOf(blobPut) < applyRequests.indexOf(logPut),
      "blob must be uploaded before attachment metadata is referenced");
    assert.equal(Buffer.from(blobPut.body).subarray(0, 4).toString("latin1"), "LSE1");
    assert.equal(blobPut.body.includes(Buffer.from("browser-created attached")), false);
    assert.deepEqual(Buffer.from(context.open(LOGICAL, new Uint8Array(blobPut.body))), FILE_BYTES);
    assert.equal(fixture.state.files.has(LOGICAL), false);
    assert.deepEqual(fixture.state.files.get(physical), blobPut.body);
    assert.deepEqual(new Uint8Array(context.open(LOGICAL, new Uint8Array(fixture.state.files.get(physical)))), new Uint8Array(FILE_BYTES));

    const logPlain = context.open(result.path, new Uint8Array(fixture.state.files.get(result.path)));
    const { header, changes } = parseLogBatch(logPlain);
    assert.equal(header.device, result.path.split("/")[2].slice(0, 12));
    assert.deepEqual(changes.map((change) => [change.f, change.v]), [
      ["task", TASK],
      ["name", "new-note.md"],
      ["mime", "text/plain"],
      ["size", FILE_BYTES.length],
      ["sha256", FILE_SHA],
    ]);
    for (const change of changes) assert.equal(change.i, preview.attachmentId);
    assert.equal(new Set(changes.map((change) => change.t)).size, 5);
    assert.equal(fixture.state.files.size, original.size + 2);
    for (const [key, value] of original) assert.deepEqual(fixture.state.files.get(key), value);
    for (const item of applyRequests) {
      assert.equal(item.url?.includes?.(PASS) ?? false, false);
      assert.equal(JSON.stringify(item.headers).includes(PASS), false);
      assert.equal(String(item.path).includes(FILE_SHA), false,
        "format-4 requests must not expose the blob SHA-256");
    }
    assert.equal(fixture.state.files.get("lists/vault.json").toString("utf8"), PINNED.toString("utf8"));

    // A fresh preview now sees the deterministic attachment as already present
    // and applying it performs no additional writes.
    const afterApply = filesSnapshot(fixture);
    const again = await previewCall(fixture);
    assert.equal(again.state, "already");
    assert.equal(again.attachmentId, preview.attachmentId);
    const filesBeforeAlready = fixture.state.files.size;
    const already = await applyCall(fixture, again);
    assert.equal(already.state, "already");
    assert.equal(already.written, false);
    assert.equal(fixture.state.files.size, filesBeforeAlready);
    assert.deepEqual([...fixture.state.files.keys()].sort(), [...afterApply.keys()].sort());
  });

  // Lost metadata response -> pending; explicit reconfirmation detects the
  // committed deterministic attachment and does not append a duplicate.
  await withFixture({ hook: { lostLogResponse: true } }, async (fixture) => {
    const originalSize = fixture.state.files.size;
    const preview = await previewCall(fixture);
    const pending = await applyCall(fixture, preview);
    assert.equal(pending.state, "pending", JSON.stringify(pending));
    assert.equal(pending.phase, "metadata");
    assert.equal(pending.requiresConfirmation, true);
    assert.equal(pending.reason, "lost-response");
    assert.match(pending.path, /^lists\/log\/[0-9a-f]{12}-0000000001\.jsonl$/);
    assertNoSecret(pending, "pending metadata result");
    assert.equal(fixture.state.files.has(pending.path), true);
    assert.equal(fixture.state.files.size, originalSize + 2);
    const retry = await applyCall(fixture, preview);
    assert.equal(retry.state, "already", JSON.stringify(retry));
    assert.equal(retry.written, false);
    assert.equal(fixture.state.files.size, originalSize + 2);
    assert.equal(fixture.state.requests.filter((item) => item.method === "PUT" && LOG_RE.test(item.rel)).length, 1);
  });

  // Committed metadata PUT with a lost response, then temporarily hidden from
  // direct GET and PROPFIND listing: the exact staged path persists durably
  // across reload, blocks another attachment from allocating a new path,
  // retries only that same path, waits while only GET or listing is delayed,
  // and resolves without duplication once visibility recovers.
  await withFixture({ hook: { lostLogResponse: true } }, async (fixture) => {
    const FILE2_BYTES = Buffer.from("second browser attachment payload\n".repeat(3), "utf8");
    const FILE2 = { name: "second.md", bytes: new Uint8Array(FILE2_BYTES) };
    const secondPreview = await previewCall(fixture, { file: FILE2 });
    const preview = await previewCall(fixture);
    const before = new Set(fixture.state.files.keys());
    const pending = await applyCall(fixture, preview);
    assert.equal(pending.state, "pending", JSON.stringify(pending));
    assert.equal(pending.phase, "metadata");
    assert.equal(pending.requiresConfirmation, true);
    assert.equal(pending.reason, "lost-response");
    const addedLogs = [...fixture.state.files.keys()]
      .filter((key) => key.startsWith("lists/log/") && !before.has(key));
    assert.equal(addedLogs.length, 1);
    const stagedPath = addedLogs[0];
    assert.equal(pending.path, stagedPath);
    fixture.state.hiddenGet.add(stagedPath);
    fixture.state.hiddenListing.add(stagedPath);

    const staged = await readStagedRows();
    assert.equal(staged.present, true);
    assert.equal(staged.rows.length, 1);
    assert.equal(staged.rows[0].path, stagedPath);
    assert.equal(staged.serialized.includes(PASS), false, "staged receipt stores no passphrase");
    assert.equal(staged.serialized.includes(CREDENTIALS.password), false, "staged receipt stores no password");
    assert.equal(staged.serialized.includes(HEADER.key), false, "staged receipt stores no wrapped key");
    assert.equal(staged.serialized.includes('"salt"'), false, "staged receipt stores no vault header");

    // Another attachment cannot allocate a new path while the receipt exists.
    await assert.rejects(() => previewCall(fixture, { file: FILE2 }),
      (error) => error.code === "unresolved-attachment");
    const blockedOther = await applyCall(fixture, secondPreview, { file: FILE2 });
    assert.equal(blockedOther.state, "failed", JSON.stringify(blockedOther));
    assert.equal(blockedOther.reason, "unresolved-attachment");
    assert.equal(fixture.state.files.size, before.size + 2, "blocked other attachment made no write");
    assert.equal(fixture.state.requests
      .filter((item) => item.method === "PUT" && LOG_RE.test(item.rel)).length, 1);

    // Reload: fresh module instance with empty in-memory receipts, same IDB.
    const reloaded = await import("../webdav-attachment-create.mjs?reload-attachment-stage=1");
    const reloadOptions = (extra = {}) => ({
      endpoint: fixture.endpoint, ...CREDENTIALS, passphrase: PASS, file: FILE, ...extra,
    });
    const reloadPreview = await reloaded.previewWebdavAttachmentCreate({
      ...reloadOptions(), vaultHeader: PINNED, listId: LIST, taskId: TASK,
    });
    assert.equal(reloadPreview.state, "ready");
    assert.equal(reloadPreview.attachmentId, preview.attachmentId);
    assert.deepEqual((await readStagedRows()).rows.map((row) => row.path), [stagedPath],
      "preview after reload stays read-only and retains the staged path");
    assert.equal(fixture.state.requests
      .filter((item) => item.method === "PUT" && LOG_RE.test(item.rel)).length, 1,
    "preview after reload sends no PUT");

    // Hidden GET/listing: explicit retry reuses the exact staged path; the
    // hidden committed object answers 412 and an unreadable readback, so the
    // receipt stays pending and no different journal path is sent.
    const hiddenRetry = await reloaded.applyWebdavAttachmentCreate(reloadOptions(), reloadPreview);
    assert.equal(hiddenRetry.state, "pending", JSON.stringify(hiddenRetry));
    assert.equal(hiddenRetry.phase, "metadata");
    assert.equal(hiddenRetry.path, stagedPath);
    assert.equal(hiddenRetry.requiresConfirmation, true);
    const logPutsAfterHidden = fixture.state.requests
      .filter((item) => item.method === "PUT" && LOG_RE.test(item.rel));
    assert.equal(logPutsAfterHidden.length, 2);
    assert.ok(logPutsAfterHidden.every((item) => item.rel === stagedPath),
      "retry never sends a different metadata journal path");
    assert.deepEqual((await readStagedRows()).rows.map((row) => row.path), [stagedPath]);
    assert.equal([...fixture.state.files.keys()]
      .filter((key) => key.startsWith("lists/log/") && !before.has(key)).length, 1);

    // Delayed listing: direct GET now authenticates the exact staged journal,
    // but it is still absent from the inventory listing, so recovery waits
    // without sending any PUT and keeps the same receipt.
    fixture.state.hiddenGet.delete(stagedPath);
    const listDelayedPreview = await reloaded.previewWebdavAttachmentCreate({
      ...reloadOptions(), vaultHeader: PINNED, listId: LIST, taskId: TASK,
    });
    assert.equal(listDelayedPreview.state, "ready");
    const listDelayed = await reloaded.applyWebdavAttachmentCreate(reloadOptions(), listDelayedPreview);
    assert.equal(listDelayed.state, "pending", JSON.stringify(listDelayed));
    assert.equal(listDelayed.reason, "not-listed");
    assert.equal(listDelayed.path, stagedPath);
    assert.equal(fixture.state.requests
      .filter((item) => item.method === "PUT" && LOG_RE.test(item.rel)).length, 2,
    "exact staged journal is not rewritten while listing is delayed");
    assert.deepEqual((await readStagedRows()).rows.map((row) => row.path), [stagedPath]);

    // Later recovery: listing exposes the exact journal; preview detects the
    // deterministic attachment, apply clears the receipt with no duplicate PUT.
    fixture.state.hiddenListing.delete(stagedPath);
    const recoveredPreview = await previewCall(fixture);
    assert.equal(recoveredPreview.state, "ready", "the panel must allow confirmation of the retained receipt");
    assert.equal(recoveredPreview.attachmentId, preview.attachmentId);
    const recovered = await applyCall(fixture, recoveredPreview);
    assert.equal(recovered.state, "already", JSON.stringify(recovered));
    assert.equal(recovered.readback, true, "matching attachment registers alone do not acknowledge the staged path");
    assert.equal(recovered.written, false);
    assert.equal(fixture.state.requests
      .filter((item) => item.method === "PUT" && LOG_RE.test(item.rel)).length, 2);
    assert.equal([...fixture.state.files.keys()]
      .filter((key) => key.startsWith("lists/log/") && !before.has(key)).length, 1);
    assert.equal((await readStagedRows()).present, false,
      "confirmed recovery clears the staged receipt database");

    // Absence of plaintext wire writes across the whole recovery flow.
    const putRequests = fixture.state.requests.filter((item) => item.method === "PUT");
    assert.ok(putRequests.length > 0);
    for (const item of putRequests) {
      assert.equal(item.headers["if-none-match"], "*");
      assert.equal(Buffer.from(item.body).subarray(0, 4).toString("latin1"), "LSE1",
        "format-4 PUT wire body must be sealed");
      assert.equal(item.body.includes(Buffer.from("new-note.md")), false);
      assert.equal(item.body.includes(Buffer.from("second.md")), false);
      assert.equal(item.body.includes(Buffer.from(TASK)), false);
      assert.equal(item.body.includes(Buffer.from(FILE_SHA)), false);
      assert.equal(item.body.includes(Buffer.from("browser-created attachment payload")), false);
      assert.equal(String(item.path).includes(PASS), false);
      assert.equal(JSON.stringify(item.headers).includes(PASS), false);
    }
  });

  // Lost metadata response before storage -> pending; the retry reuses the
  // exact staged log path and plaintext batch, then commits once.
  await withFixture({ hook: { dropLogBeforeStore: true } }, async (fixture) => {
    const preview = await previewCall(fixture);
    const pending = await applyCall(fixture, preview);
    assert.equal(pending.state, "pending");
    assert.equal(pending.phase, "metadata");
    assert.equal(fixture.state.files.has(pending.path), false);
    const retry = await applyCall(fixture, preview);
    assert.equal(retry.state, "created", JSON.stringify(retry));
    assert.equal(retry.path, pending.path);
    assert.equal(retry.written, true);
    const logPuts = fixture.state.requests.filter((item) => item.method === "PUT" && LOG_RE.test(item.rel));
    assert.equal(logPuts.length, 2);
    assert.equal(logPuts[0].rel, logPuts[1].rel);
    {
      const context = await unlockSealedVault(PASS, HEADER.vault, HEADER);
      assert.deepEqual(
        Buffer.from(context.open(pending.path, new Uint8Array(logPuts[0].body))),
        Buffer.from(context.open(pending.path, new Uint8Array(logPuts[1].body))),
        "retry reuses the exact staged metadata plaintext batch",
      );
    }
    assert.equal(fixture.state.files.size, ENCRYPTED_FILES.size + 2);
  });

  // Unrelated bound sync advances the vault clock while a metadata PUT was
  // dropped before storage: retry of the same receipt stays valid because
  // freshness only checks the registers this attachment can affect.
  await withFixture({ hook: { dropLogBeforeStore: true } }, async (fixture) => {
    const preview = await previewCall(fixture);
    const pending = await applyCall(fixture, preview);
    assert.equal(pending.state, "pending", JSON.stringify(pending));
    const stagedPath = pending.path;
    assert.deepEqual((await readStagedRows()).rows.map((row) => row.path), [stagedPath]);

    const context = await unlockSealedVault(PASS, HEADER.vault, HEADER);
    const unrelatedPath = "lists/log/abcdef123456-0000000001.jsonl";
    const unrelatedBatch = `${JSON.stringify({ v: 2, device: "abcdef123456", seq: 1, count: 1 })}\n`
      + `${JSON.stringify({ k: "task", i: INBOX_TASK, f: "title", v: "Unrelated synced task", t: "ffffffffffff-0001-abcdef123456" })}\n`;
    fixture.state.files.set(unrelatedPath,
      Buffer.from(context.seal(unrelatedPath, new TextEncoder().encode(unrelatedBatch))));

    const retryPreview = await previewCall(fixture);
    assert.equal(retryPreview.state, "ready");
    const retry = await applyCall(fixture, retryPreview);
    assert.equal(retry.state, "created", JSON.stringify(retry));
    assert.equal(retry.path, stagedPath);
    assert.equal((await readStagedRows()).present, false);
    const logPuts = fixture.state.requests
      .filter((item) => item.method === "PUT" && LOG_RE.test(item.rel));
    assert.deepEqual(logPuts.map((item) => item.rel), [stagedPath, stagedPath],
      "retry reuses the exact staged path after an unrelated sync");
    {
      const opened = await unlockSealedVault(PASS, HEADER.vault, HEADER);
      assert.deepEqual(
        Buffer.from(opened.open(stagedPath, new Uint8Array(logPuts[0].body))),
        Buffer.from(opened.open(stagedPath, new Uint8Array(logPuts[1].body))),
      );
    }
  });

  // Persisted staged receipts are validated before any resend: content digest,
  // canonical HLC/device form, monotonic stamps and freshness against the
  // current register HLC. An altered stamp cannot become an invalid or ignored
  // remote write; the receipt stays pending and no journal is sent.
  await withFixture({ hook: { dropLogBeforeStore: true } }, async (fixture) => {
    const preview = await previewCall(fixture);
    const pending = await applyCall(fixture, preview);
    assert.equal(pending.state, "pending", JSON.stringify(pending));
    const stagedPath = pending.path;
    const staged = await readStagedRows();
    assert.equal(staged.rows.length, 1);
    const originalRow = structuredClone(staged.rows[0]);
    const logPutsBefore = () => fixture.state.requests
      .filter((item) => item.method === "PUT" && LOG_RE.test(item.rel)).length;
    assert.equal(logPutsBefore(), 1, "initial dropped metadata PUT only");

    // Altered persisted content without recomputing the digest is rejected.
    {
      const tampered = structuredClone(originalRow);
      tampered.headerSha256 = "f".repeat(64);
      await writeStagedRow(tampered);
      await assert.rejects(() => previewCall(fixture),
        (error) => error.code === "staged-corrupt");
      const blocked = await applyCall(fixture, preview);
      assert.equal(blocked.state, "failed", JSON.stringify(blocked));
      assert.equal(blocked.reason, "staged-corrupt");
      assert.equal(logPutsBefore(), 1);
      assert.equal(fixture.state.files.has(stagedPath), false);
    }

    // Canonical but wrong-device HLC is rejected even with a matching digest.
    {
      const tampered = structuredClone(originalRow);
      tampered.changes[0].stamp = "000000000002-0000-bbbbbbbbbbbb";
      tampered.contentDigest = stagedContentDigest(tampered);
      await writeStagedRow(tampered);
      await assert.rejects(() => previewCall(fixture),
        (error) => error.code === "staged-corrupt");
      const blocked = await applyCall(fixture, preview);
      assert.equal(blocked.state, "failed", JSON.stringify(blocked));
      assert.equal(blocked.reason, "staged-corrupt");
      assert.equal(logPutsBefore(), 1);
      assert.equal(fixture.state.files.has(stagedPath), false);
    }

    // Canonical, same-device, internally monotonic but historically stale HLCs
    // fail freshness against the current register clock before any resend.
    {
      const tampered = structuredClone(originalRow);
      tampered.changes = tampered.changes.map((change, index) => ({
        ...change,
        stamp: `000000000002-${index.toString(16).padStart(4, "0")}-${tampered.device}`,
      }));
      tampered.contentDigest = stagedContentDigest(tampered);
      await writeStagedRow(tampered);
      const stalePreview = await previewCall(fixture);
      assert.equal(stalePreview.state, "ready");
      const blocked = await applyCall(fixture, stalePreview);
      assert.equal(blocked.state, "failed", JSON.stringify(blocked));
      assert.equal(blocked.reason, "staged-corrupt");
      assert.equal(logPutsBefore(), 1, "stale staged stamp must not be resent");
      assert.equal(fixture.state.files.has(stagedPath), false);
      assert.deepEqual((await readStagedRows()).rows.map((row) => row.path), [stagedPath],
        "stale staged receipt remains pending");
    }

    // The untouched exact staged receipt still creates once at the same path.
    await writeStagedRow(originalRow);
    const retry = await applyCall(fixture, preview);
    assert.equal(retry.state, "created", JSON.stringify(retry));
    assert.equal(retry.path, stagedPath);
    const finalPuts = fixture.state.requests
      .filter((item) => item.method === "PUT" && LOG_RE.test(item.rel));
    assert.equal(finalPuts.length, 2);
    assert.ok(finalPuts.every((item) => item.rel === stagedPath));
    assert.equal((await readStagedRows()).present, false);
  });

  // Lost blob response -> pending before metadata; retry authenticates the
  // already-stored blob at the logical path and then appends metadata once.
  await withFixture({ hook: { lostBlobResponse: true } }, async (fixture) => {
    const preview = await previewCall(fixture);
    const pending = await applyCall(fixture, preview);
    assert.equal(pending.state, "pending", JSON.stringify(pending));
    assert.equal(pending.phase, "blob");
    assert.equal(pending.requiresConfirmation, true);
    assert.equal(fixture.state.requests.filter((item) => item.method === "PUT" && LOG_RE.test(item.rel)).length, 0);
    const context = await unlockSealedVault(PASS, HEADER.vault, HEADER);
    const hidden = await context.blobName(FILE_SHA);
    const physical = `lists/blobs/${hidden.slice(0, 2)}/${hidden}`;
    assert.equal(fixture.state.files.has(physical), true);
    const retry = await applyCall(fixture, preview);
    assert.equal(retry.state, "created", JSON.stringify(retry));
    assert.equal(retry.httpStatus, 201);
    assert.equal(fixture.state.files.size, ENCRYPTED_FILES.size + 2);
    assert.equal(fixture.state.requests.filter((item) => item.method === "PUT" && LOG_RE.test(item.rel)).length, 1);
  });

  // Corrupted blob readback prevents any metadata reference.
  await withFixture({ hook: { corruptBlobAfterStore: true } }, async (fixture) => {
    const preview = await previewCall(fixture);
    const result = await applyCall(fixture, preview);
    assert.equal(result.state, "failed", JSON.stringify(result));
    assert.equal(result.reason, "byte-conflict");
    assert.equal(result.attachment.id, preview.attachmentId);
    assert.equal(fixture.state.requests.filter((item) => item.method === "PUT" && LOG_RE.test(item.rel)).length, 0);
    assert.equal(fixture.state.files.size, ENCRYPTED_FILES.size + 1);
  });

  // Vault change before MKCOL stops folder creation; refused MKCOL never
  // permits metadata append.
  await withFixture({
    hook: { vaultAfterMissingFolder: Buffer.from(JSON.stringify({ ...HEADER, salt: "AAAAAAAAAAAAAAAAAAAAAA==" })) },
  }, async (fixture) => {
    const preview = await previewCall(fixture);
    const result = await applyCall(fixture, preview);
    assert.equal(result.state, "failed", JSON.stringify(result));
    assert.equal(result.reason, "vault-changed");
    assert.equal(fixture.state.requests.filter((item) => item.method === "MKCOL").length, 0);
    assert.equal(fixture.state.requests.filter((item) => item.method === "PUT" && LOG_RE.test(item.rel)).length, 0);
  });
  await withFixture({ hook: { mkcolStatus: 403 } }, async (fixture) => {
    const preview = await previewCall(fixture);
    const result = await applyCall(fixture, preview);
    assert.equal(result.state, "failed", JSON.stringify(result));
    assert.equal(result.reason, "forbidden");
    assert.equal(fixture.state.requests.filter((item) => item.method === "PUT" && LOG_RE.test(item.rel)).length, 0);
    assert.equal(fixture.state.files.size, ENCRYPTED_FILES.size);
  });

  // Validation failures stop before any write and never persist secrets.
  await withFixture({}, async (fixture) => {
    const huge = { name: "big.bin", size: MAX_ATTACHMENT_BYTES + 1, async arrayBuffer() { throw new Error("must not read"); } };
    await assert.rejects(() => previewCall(fixture, { file: huge }),
      (error) => error.code === "file-too-large");
    assert.equal(fixture.state.requests.length, 0);
    await assert.rejects(() => previewCall(fixture, { passphrase: "wrong passphrase" }),
      (error) => error.code === "wrong-passphrase");
    await assert.rejects(() => previewCall(fixture, { taskId: SUBTASK }),
      (error) => error.code === "subtask");
    await assert.rejects(() => previewCall(fixture, { taskId: INBOX_TASK }),
      (error) => error.code === "task-not-found");
    await assert.rejects(() => previewCall(fixture, { vaultHeader: FORMAT2_PINNED }),
      (error) => error.code === "unsupported-vault");
    const preview = await previewCall(fixture);
    const writesBefore = fixture.state.requests.filter((item) => item.method !== "GET"
      && item.method !== "PROPFIND").length;
    const tampered = { ...preview };
    const badPreview = await applyCall(fixture, tampered);
    assert.equal(badPreview.state, "failed");
    assert.equal(badPreview.reason, "invalid-preview");
    const changedFile = { name: "new-note.md", bytes: new Uint8Array([1, 2, 3]) };
    const mismatch = await applyCall(fixture, preview, { file: changedFile });
    assert.equal(mismatch.state, "failed");
    assert.equal(mismatch.reason, "file-mismatch");
    assert.equal(fixture.state.requests.filter((item) => item.method !== "GET"
      && item.method !== "PROPFIND").length, writesBefore);
    assert.equal(fixture.state.files.size, ENCRYPTED_FILES.size);
    assertNoSecret(mismatch, "failed apply result");
  });

  console.log(
    "PASS WebDAV attachment creation: read-only preview, deterministic UUID, native metadata, "
    + "MKCOL physical folders with pinned header, sealed blob before reference, staged retry no duplicate, "
    + "pending blob/metadata, readback/vault conflict fail-closed, validation",
  );
}

main().catch((error) => {
  console.error("TEST FAILED:", error?.stack ?? String(error));
  process.exitCode = 1;
});
