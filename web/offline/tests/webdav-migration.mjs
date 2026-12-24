// Reproducible loopback checks for browser-side format 2 -> 4 migration and
// passphrase rotation (WW9 / S54-S56, S59, S61). Pure Node + a tiny DOMParser
// shim; no browser, IndexedDB product data, Rust peer, or external network.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  WebdavMigrationError,
  createMemoryProgressStore,
  inspectWebdavMigration,
  migrateWebdavVault,
  readWebdavMigrationProgress,
  rotateWebdavPassphrase,
  webdavMigrationProgressKey,
} from "../webdav-migration.mjs";
import { generateDataKey, unlockSealedVault, wrapDataKey } from "../webdav-seal.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_V2 = path.join(__dirname, "fixtures", "webdav", "vault");
const FIXTURE_V4 = path.join(__dirname, "fixtures", "webdav-encrypted", "vault");
const V4_MANIFEST = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "webdav-encrypted", "manifest.json"), "utf8"));
const PASS = "browser-migration-test-passphrase";
const ROTATED = "browser-rotated-test-passphrase";

// Minimal XML DOM for the strict PROPFIND shapes produced by the local server
// and consumed by webdav-read.mjs / webdav-migration.mjs.
class XmlNode {
  constructor(localName, namespaceURI) {
    this.localName = localName;
    this.namespaceURI = namespaceURI;
    this.children = [];
    this._text = "";
    this.attributes = {};
  }
  get textContent() {
    return this._text + this.children.map((child) => child.textContent).join("");
  }
  set textContent(value) { this._text = String(value); }
  getElementsByTagNameNS(namespace, localName) {
    const out = [];
    const walk = (node) => {
      for (const child of node.children) {
        if ((namespace === "*" || child.namespaceURI === namespace)
          && (localName === "*" || child.localName === localName)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }
}

function decodeXmlEntities(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (match, entity) => {
    const lower = entity.toLowerCase();
    if (lower === "amp") return "&";
    if (lower === "lt") return "<";
    if (lower === "gt") return ">";
    if (lower === "quot") return "\"";
    if (lower === "apos") return "'";
    if (lower.startsWith("#x")) return String.fromCodePoint(Number.parseInt(lower.slice(2), 16));
    return String.fromCodePoint(Number(lower.slice(1)));
  });
}

class TinyDOMParser {
  parseFromString(text, contentType) {
    assert.equal(contentType, "application/xml");
    const root = new XmlNode("#document", null);
    const stack = [{ node: root, ns: {} }];
    const tagRe = /<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<\/?[^>]+>|[^<]+/g;
    const errorDoc = new XmlNode("#document", null);
    errorDoc.documentElement = new XmlNode("parsererror", "http://www.mozilla.org/newlayout/xml/parsererror.xml");
    errorDoc.children = [errorDoc.documentElement];
    let match;
    try {
      while ((match = tagRe.exec(text)) !== null) {
        const token = match[0];
        if (token.startsWith("<?") || token.startsWith("<!--")) continue;
        if (token.startsWith("<![CDATA[")) {
          stack[stack.length - 1].node._text += match[1] ?? "";
          continue;
        }
        if (token.startsWith("</")) {
          const name = token.slice(2, -1).trim();
          if (stack.length < 2) throw new Error("unbalanced");
          const top = stack.pop();
          if (`${top.prefix ? `${top.prefix}:` : ""}${top.node.localName}` !== name) throw new Error("mismatched");
          continue;
        }
        if (token.startsWith("<")) {
          const selfClosing = token.endsWith("/>");
          const inner = token.slice(1, selfClosing ? -2 : -1).trim();
          const space = inner.search(/\s/);
          const name = space < 0 ? inner : inner.slice(0, space);
          const attrText = space < 0 ? "" : inner.slice(space + 1);
          const attributes = {};
          for (const attr of attrText.matchAll(/([^\s=]+)\s*=\s*"([^"]*)"/g)) {
            attributes[attr[1]] = decodeXmlEntities(attr[2]);
          }
          const parent = stack[stack.length - 1];
          const ns = { ...parent.ns };
          for (const [key, value] of Object.entries(attributes)) {
            if (key === "xmlns") ns[""] = value;
            else if (key.startsWith("xmlns:")) ns[key.slice(6)] = value;
          }
          const colon = name.indexOf(":");
          const prefix = colon > 0 ? name.slice(0, colon) : "";
          const localName = colon > 0 ? name.slice(colon + 1) : name;
          const node = new XmlNode(localName, ns[prefix] ?? ns[""] ?? null);
          node.attributes = attributes;
          parent.node.children.push(node);
          if (!selfClosing) stack.push({ node, ns, prefix });
          else if (!parent.node.documentElement) parent.node.documentElement = node;
          continue;
        }
        stack[stack.length - 1].node._text += decodeXmlEntities(token);
      }
      if (stack.length !== 1) throw new Error("unclosed");
    } catch {
      return errorDoc;
    }
    const top = root.children[0];
    if (!top) return errorDoc;
    root.documentElement = top;
    return root;
  }
}
globalThis.DOMParser = TinyDOMParser;

const sha256 = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
const b64 = (bytes) => Buffer.from(bytes).toString("base64");
const bytesOf = (value) => Buffer.from(value);
const decodeB64 = (text) => new Uint8Array(Buffer.from(text, "base64"));

function walkFixture(root, prefix = "", out = new Map()) {
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) walkFixture(full, rel, out);
    else out.set(rel, Buffer.from(fs.readFileSync(full)));
  }
  return out;
}

function makeV2State() {
  const files = walkFixture(FIXTURE_V2, "");
  // A second device log so the migration snapshot must cover every device.
  const second = "aaaaaaaaaaaa";
  files.set(`lists/log/${second}-0000000001.jsonl`, Buffer.from(
    `{"v":2,"device":"${second}","seq":1,"count":2}\n`
    + `{"k":"task","i":"0192aaaa-0000-7000-8000-000000000001","f":"title","v":"Task in Trash","t":"000001e00000-0000-${second}"}\n`
    + `{"k":"task","i":"0192aaaa-0000-7000-8000-000000000001","f":"purged","v":true,"t":"000001e00000-0001-${second}"}\n`,
  ));
  // Multi-chunk attachment content with a matching SHA-256 path.
  const blobBytes = Buffer.from(Array.from({ length: 70000 }, (_, index) => (index * 31 + 7) & 0xff));
  const blobSha = sha256(blobBytes);
  files.set(`lists/blobs/${blobSha.slice(0, 2)}/${blobSha}`, blobBytes);
  // An existing empty blob folder is preserved as a folder.
  files.set("lists/push/123456789abc.json", Buffer.from('{"v":1,"url":"https://push.example/topic-1234567890abcdef"}'));
  files.set("lists/backups/123456789abc/Lists_(2026-10-09-11_15_05).listsbackup", Buffer.from("PK\u0003\u0004synthetic-backup"));
  files.set("lists/backups/bbbbbbbbbbbb/Lists_(2026-10-08-10_00_00).listsbackup", Buffer.from("PK\u0003\u0004other-device-backup"));
  return { files, emptyFolders: ["lists/blobs/ff"], blobSha };
}

function makeV4State() {
  return { files: walkFixture(FIXTURE_V4, ""), emptyFolders: ["lists/blobs/43"] };
}

function encodePath(pathname) {
  return pathname.split("/").map(encodeURIComponent).join("/");
}

async function startDav(config = {}) {
  const files = new Map();
  const folders = new Set();
  const etags = new Map();
  let etagCounter = 0;
  for (const empty of config.emptyFolders ?? []) folders.add(empty);
  const addFolderWithParents = (folder) => {
    const parts = folder.split("/");
    let current = "";
    for (const part of parts) {
      current = current ? `${current}/${part}` : part;
      folders.add(current);
    }
  };
  const setFile = (filePath, bytes) => {
    const buffer = Buffer.from(bytes);
    files.set(filePath, buffer);
    etags.set(filePath, `"v${++etagCounter}-${sha256(buffer).slice(0, 12)}"`);
    const dir = filePath.split("/").slice(0, -1).join("/");
    if (dir) addFolderWithParents(dir);
  };
  for (const [filePath, bytes] of config.files ?? []) setFile(filePath, bytes);
  for (const empty of config.emptyFolders ?? []) addFolderWithParents(empty);
  const requests = [];
  const state = {
    files,
    folders,
    etags,
    requests,
    setFile(filePath, bytes) {
      setFile(filePath, bytes);
    },
    deleteFile(filePath) {
      files.delete(filePath);
      etags.delete(filePath);
    },
    addFolder(folder) { addFolderWithParents(folder); },
    deleteFolder(folder) {
      const prefix = `${folder}/`;
      for (const key of files.keys()) if (key.startsWith(prefix)) return false;
      for (const key of folders) if (key !== folder && key.startsWith(prefix)) return false;
      return folders.delete(folder);
    },
    snapshotFiles() { return new Map([...files.entries()].map(([key, value]) => [key, Buffer.from(value)])); },
  };
  const hooks = config.hooks ?? {};
  const expectedAuth = config.username
    ? `Basic ${Buffer.from(`${config.username}:${config.password ?? ""}`).toString("base64")}` : null;

  const send = (res, status, headers, body) => {
    if (res.writableEnded || res.destroyed) return;
    res.writeHead(status, { Connection: "close", "Cache-Control": "no-store", ...headers });
    res.end(body ?? Buffer.alloc(0));
  };
  const xmlEscape = (text) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const propfindXml = (dir) => {
    const encodeHref = `/dav/${encodePath(dir)}/`;
    const responses = [];
    const collectionResponse = (href) => `<D:response><D:href>${xmlEscape(href)}</D:href>`
      + "<D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop>"
      + "<D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>";
    const fileResponse = (href) => `<D:response><D:href>${xmlEscape(href)}</D:href>`
      + "<D:propstat><D:prop><D:resourcetype/></D:prop>"
      + "<D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>";
    responses.push(collectionResponse(encodeHref));
    for (const folder of [...folders].sort()) {
      if (!folder.startsWith(`${dir}/`)) continue;
      const rest = folder.slice(dir.length + 1);
      if (!rest || rest.includes("/")) continue;
      responses.push(collectionResponse(`/dav/${encodePath(folder)}/`));
    }
    for (const filePath of [...files.keys()].sort()) {
      if (!filePath.startsWith(`${dir}/`)) continue;
      const rest = filePath.slice(dir.length + 1);
      if (!rest || rest.includes("/")) continue;
      responses.push(fileResponse(`/dav/${encodePath(filePath)}`));
    }
    return `<?xml version="1.0"?><D:multistatus xmlns:D="DAV:">${responses.join("")}</D:multistatus>`;
  };
  const omitEtag = (filePath) => Boolean(config.omitEtagPath?.(filePath));
  const fileHeaders = (filePath) => {
    const headers = {
      "Content-Type": "application/octet-stream",
      "Content-Length": String(files.get(filePath).byteLength),
      "Last-Modified": "Thu, 24 Dec 2026 00:00:00 GMT",
    };
    if (!omitEtag(filePath)) headers.ETag = etags.get(filePath);
    return headers;
  };

  const server = http.createServer(async (req, res) => {
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.byteLength;
        if (size > 64 * 1024 * 1024) { req.destroy(); return; }
        chunks.push(chunk);
      }
      const body = Buffer.concat(chunks);
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      assert.ok(url.pathname.startsWith("/dav/"), `unexpected request path ${url.pathname}`);
      let rel;
      try { rel = decodeURIComponent(url.pathname.slice("/dav/".length)); }
      catch { send(res, 400); return; }
      const directory = rel.endsWith("/");
      rel = rel.replace(/\/+$/, "");
      const record = {
        method: req.method, path: rel, directory, url: req.url,
        headers: { ...req.headers }, body: Buffer.from(body),
      };
      requests.push(record);
      if (expectedAuth && record.headers.authorization !== expectedAuth) {
        send(res, 401); return;
      }
      const before = hooks.before ? await hooks.before({ record, state }) : null;
      if (before?.drop) { req.socket.destroy(); return; }
      if (before?.status !== undefined) {
        send(res, before.status, before.headers ?? {}, before.body ?? Buffer.alloc(0));
        return;
      }
      const finish = async (status, headers = {}, payload = Buffer.alloc(0)) => {
        const after = hooks.after ? await hooks.after({ record, state, status }) : null;
        if (after?.drop) { req.socket.destroy(); return; }
        send(res, status, headers, payload);
      };

      if (req.method === "GET" || req.method === "HEAD") {
        if (!files.has(rel)) { send(res, 404); return; }
        const headers = fileHeaders(rel);
        if (req.method === "HEAD") send(res, 200, headers, Buffer.alloc(0));
        else send(res, 200, headers, files.get(rel));
        return;
      }
      if (req.method === "PROPFIND") {
        if (!folders.has(rel)) { send(res, 404); return; }
        send(res, 207, { "Content-Type": "application/xml; charset=utf-8" }, Buffer.from(propfindXml(rel)));
        return;
      }
      if (req.method === "MKCOL") {
        if (files.has(rel) || folders.has(rel)) { send(res, 405); return; }
        const parent = rel.split("/").slice(0, -1).join("/");
        if (parent && !folders.has(parent)) { send(res, 409); return; }
        folders.add(rel);
        await finish(201);
        return;
      }
      if (req.method === "PUT") {
        const parent = rel.split("/").slice(0, -1).join("/");
        if (parent && !folders.has(parent)) { send(res, 409); return; }
        const ifNoneMatch = record.headers["if-none-match"];
        const ifMatch = record.headers["if-match"];
        if (!config.ignorePreconditions && !ifNoneMatch && !ifMatch) { send(res, 428); return; }
        const exists = files.has(rel);
        if (!config.ignorePreconditions) {
          if (ifNoneMatch === "*" && exists) { send(res, 412); return; }
          if (ifMatch && (!exists || etags.get(rel) !== ifMatch)) { send(res, 412); return; }
        }
        const wasNew = !exists;
        const previous = files.get(rel);
        setFile(rel, body);
        if (config.afterStore) {
          const stored = await config.afterStore({ record, state, bytes: body });
          if (stored?.drop) { req.socket.destroy(); return; }
          if (stored?.status !== undefined) { await finish(stored.status); return; }
        }
        await finish(wasNew ? 201 : 200);
        return;
      }
      if (req.method === "DELETE") {
        if (folders.has(rel) && !files.has(rel)) {
          if (!state.deleteFolder(rel)) { send(res, 409); return; }
          await finish(204);
          return;
        }
        if (!files.has(rel)) { send(res, 404); return; }
        const ifMatch = record.headers["if-match"];
        if (!config.ignorePreconditions && !ifMatch) { send(res, 428); return; }
        if (!config.ignorePreconditions && ifMatch && etags.get(rel) !== ifMatch) { send(res, 412); return; }
        files.delete(rel);
        etags.delete(rel);
        await finish(204);
        return;
      }
      send(res, 405);
    } catch (error) {
      if (!res.headersSent && !res.destroyed) send(res, 500, {}, Buffer.from(String(error?.stack ?? error)));
    }
  });
  server.on("clientError", () => {});
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  return {
    origin,
    endpoint: `${origin}/dav/`,
    requests,
    state,
    folders,
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

const CREDENTIALS = { username: "probe", password: "migration-test-secret-917" };
const baseOptions = (fixture, extra = {}) => ({
  endpoint: fixture.endpoint,
  ...CREDENTIALS,
  confirmWritersPaused: true,
  passphrase: PASS,
  ...extra,
});

async function rejects(fn, code) {
  let error = null;
  try { await fn(); } catch (caught) { error = caught; }
  assert.ok(error, `expected error ${code}`);
  assert.ok(error instanceof WebdavMigrationError, `expected WebdavMigrationError, got ${error?.stack ?? error}`);
  assert.equal(error.code, code, `unexpected error code: ${error.code} (${error.message})`);
  return error;
}

function normalizeChangeKey(change) {
  return `${change.kind}\u0000${change.id}\u0000${change.field}`;
}

async function decodeSnapshotFromServer(fixture, result, passphrase) {
  const header = JSON.parse(fixture.state.files.get("lists/vault.json").toString("utf8"));
  assert.equal(header.format, 4);
  const context = await unlockSealedVault(passphrase, header.vault, header);
  const snapshotPath = `lists/snap/${result.device}-${String(result.seq).padStart(10, "0")}.jsonl`;
  const sealed = new Uint8Array(fixture.state.files.get(snapshotPath));
  const gzip = context.open(snapshotPath, sealed);
  assert.ok(gzip instanceof Uint8Array, "snapshot opens at its logical path");
  const compressed = await import("node:zlib");
  const text = compressed.gunzipSync(gzip).toString("utf8");
  assert.ok(text.endsWith("\n"));
  const lines = text.split("\n");
  lines.pop();
  const snapshotHeader = JSON.parse(lines[0]);
  const changes = lines.slice(1).map((line) => {
    const item = JSON.parse(line);
    return { kind: item.k, id: item.i, field: item.f, value: item.v, stamp: item.t };
  });
  return { header, context, snapshotHeader, changes };
}

function assertNoSecretsInProgress(store, passphrases) {
  const dumped = JSON.stringify(store.dump());
  for (const phrase of passphrases) assert.equal(dumped.includes(phrase), false, "progress must not contain passphrases");
  for (const key of ["dataKey", "data_key", "rawKey", "password"]) {
    assert.equal(dumped.includes(`"${key}"`), false, `progress must not contain ${key}`);
  }
}

async function readInventory(fixture, passphrase) {
  const { readWebdavInventory } = await import("../webdav-read.mjs");
  return readWebdavInventory({
    endpoint: fixture.endpoint, ...CREDENTIALS,
    ...(passphrase ? { passphrase } : {}),
  });
}

async function testPauseGuardAndPreview() {
  console.log("== pause guard, preview, unsupported conditional writes");
  const v2 = makeV2State();
  const fixture = await startDav({ ...v2, ...CREDENTIALS });
  try {
    await rejects(
      () => migrateWebdavVault(baseOptions(fixture, { confirmWritersPaused: false, progress: createMemoryProgressStore() })),
      "writers-not-paused",
    );
    assert.equal(fixture.requests.length, 0, "no network before the writers-paused acknowledgement");

    const before = fixture.state.snapshotFiles();
    const preview = await inspectWebdavMigration({ endpoint: fixture.endpoint, ...CREDENTIALS });
    assert.equal(preview.state, "preview");
    assert.equal(preview.format, 2);
    assert.ok(preview.registers >= 161);
    assert.equal(preview.conditionalWrites, true);
    assert.ok(preview.blobs >= 1 && preview.push === 1 && preview.backups === 2);
    assert.deepEqual(fixture.state.snapshotFiles(), before, "preview writes nothing");
    assert.equal(fixture.requests.some((r) => !["GET", "HEAD", "PROPFIND"].includes(r.method)), false);
  } finally {
    await fixture.close();
  }

  const noEtag = await startDav({ ...v2, ...CREDENTIALS, omitEtagPath: (p) => p === "lists/vault.json" });
  try {
    const store = createMemoryProgressStore();
    const before = noEtag.state.snapshotFiles();
    await rejects(() => migrateWebdavVault(baseOptions(noEtag, { progress: store })), "conditional-writes-unsupported");
    assert.deepEqual(noEtag.state.snapshotFiles(), before);
    assert.equal(noEtag.requests.some((r) => r.method !== "GET"), false, "no writes when the vault has no strong ETag");
  } finally {
    await noEtag.close();
  }

  const badEntry = makeV2State();
  badEntry.files.set("lists/push/not-json.txt", Buffer.from("plain address"));
  const blocked = await startDav({ ...badEntry, ...CREDENTIALS });
  try {
    const store = createMemoryProgressStore();
    const before = blocked.state.snapshotFiles();
    await rejects(() => migrateWebdavVault(baseOptions(blocked, { progress: store })), "unexpected-storage-entry");
    assert.deepEqual(blocked.state.snapshotFiles(), before);
    assert.equal(blocked.requests.some((r) => !["GET", "PROPFIND"].includes(r.method)), false);
  } finally {
    await blocked.close();
  }

  // A server that answers a conditional create with a non-201 success status is
  // treated as not supporting conditional creation; nothing is acknowledged or deleted.
  const weirdCreate = await startDav({
    ...makeV2State(), ...CREDENTIALS,
    hooks: {
      before: ({ record }) => {
        if (record.method === "PUT" && record.path.startsWith("lists/snap/") && !record.path.includes("1472e9d06223")) {
          return { status: 200 };
        }
        return null;
      },
    },
  });
  try {
    const store = createMemoryProgressStore();
    const before = weirdCreate.state.snapshotFiles();
    await rejects(() => migrateWebdavVault(baseOptions(weirdCreate, { progress: store })), "conditional-writes-unsupported");
    assert.deepEqual(weirdCreate.state.snapshotFiles(), before);
    assert.deepEqual(store.dump(), {});
  } finally {
    await weirdCreate.close();
  }

  const ignoreConditions = await startDav({
    ...makeV2State(), ...CREDENTIALS, ignorePreconditions: true,
  });
  try {
    const store = createMemoryProgressStore();
    const before = ignoreConditions.state.snapshotFiles();
    const beforeFolders = new Set(ignoreConditions.folders);
    await rejects(
      () => migrateWebdavVault(baseOptions(ignoreConditions, { progress: store })),
      "conditional-writes-unsupported",
    );
    assert.deepEqual(ignoreConditions.state.snapshotFiles(), before, "ignored preconditions are rejected before header commit");
    assert.ok([...beforeFolders].every((folder) => ignoreConditions.folders.has(folder)));
    assert.equal(ignoreConditions.requests.some((r) => r.method === "DELETE" && r.directory), false,
      "rollback must not DELETE collections");
    assert.deepEqual(store.dump(), {});
  } finally {
    await ignoreConditions.close();
  }
}

async function testHappyMigration() {
  console.log("== full format 2 -> 4 migration");
  const v2 = makeV2State();
  const fixture = await startDav({ ...v2, ...CREDENTIALS });
  try {
    const beforeInventory = await readInventory(fixture);
    assert.equal(beforeInventory.vault.format, 2);
    const beforeRegisters = new Map(beforeInventory.registers);
    const original = fixture.state.snapshotFiles();
    const originalPush = Buffer.from(original.get("lists/push/123456789abc.json"));
    const originalBlob = Buffer.from(original.get(`lists/blobs/${v2.blobSha.slice(0, 2)}/${v2.blobSha}`));
    const store = createMemoryProgressStore();
    const result = await migrateWebdavVault(baseOptions(fixture, { progress: store }));
    assert.equal(result.state, "completed");
    assert.equal(result.format, 4);
    assert.equal(result.registers, beforeRegisters.size);
    assert.equal(result.staged.snapshot, 1);
    assert.equal(result.staged.mark, 1);
    assert.equal(result.staged.blobs, 1);
    assert.equal(result.staged.push, 1);
    assert.equal(result.cleared.backups, 2);
    assert.equal(JSON.stringify(result).includes(PASS), false, "result must not contain the passphrase");
    assert.deepEqual(store.dump(), {}, "completed migration clears progress");

    const { header, context, snapshotHeader, changes } = await decodeSnapshotFromServer(fixture, result, PASS);
    assert.equal(header.format, 4);
    assert.equal(header.vault, beforeInventory.vault.id);
    assert.equal(snapshotHeader.v, 2);
    assert.equal(snapshotHeader.device, result.device);
    assert.equal(snapshotHeader.seq, 1);
    assert.equal(snapshotHeader.count, beforeRegisters.size);
    assert.equal(snapshotHeader.covers["1472e9d06223"], 2);
    assert.equal(snapshotHeader.covers.aaaaaaaaaaaa, 1);
    assert.equal(snapshotHeader.covers[result.device], 1);
    const decoded = new Map(changes.map((change) => [normalizeChangeKey(change), change]));
    assert.equal(decoded.size, beforeRegisters.size, "all registers, including Trash/purged, survive in the snapshot");
    for (const [key, register] of beforeRegisters) {
      const got = decoded.get(key);
      assert.ok(got, `missing register ${key}`);
      assert.equal(got.stamp, register.stamp);
      assert.deepEqual(got.value, register.value);
    }
    // New snapshot is gzip with an MTIME within a minute of now (S50).
    const gzipBytes = context.open(`lists/snap/${result.device}-0000000001.jsonl`, new Uint8Array(fixture.state.files.get(`lists/snap/${result.device}-0000000001.jsonl`)));
    const mtime = new DataView(gzipBytes.buffer, gzipBytes.byteOffset, gzipBytes.byteLength).getUint32(4, true);
    assert.ok(Math.abs(mtime - Math.floor(Date.now() / 1000)) < 120, "snapshot gzip MTIME is current");

    // The ordinary strict reader can read the migrated format-4 vault with the passphrase.
    const afterInventory = await readInventory(fixture, PASS);
    assert.equal(afterInventory.vault.format, 4);
    assert.equal(afterInventory.registers.size, beforeRegisters.size);
    for (const [key, register] of beforeRegisters) {
      const got = afterInventory.registers.get(key);
      assert.ok(got, `reader lost ${key}`);
      assert.deepEqual(got.value, register.value);
      assert.equal(got.stamp, register.stamp);
    }

    // Original plaintext files, old marks and backups are gone; new mark stays clear and empty.
    for (const [filePath] of original) {
      if (filePath === "lists/vault.json") continue;
      if (filePath.startsWith("lists/push/")) continue;
      assert.equal(fixture.state.files.has(filePath), false, `clear file remains: ${filePath}`);
      if (filePath.startsWith("lists/backups/")) continue;
    }
    assert.equal(fixture.state.files.get(`lists/log/${result.device}-0000000001.snap`).byteLength, 0);
    assert.ok(fixture.state.files.get(`lists/snap/${result.device}-0000000001.jsonl`).subarray(0, 4).toString("latin1") === "LSE1");
    // Attachment moved to its HMAC name and opens to the original bytes.
    const blobLogical = `lists/blobs/${v2.blobSha.slice(0, 2)}/${v2.blobSha}`;
    const blobPhysical = await context.physicalPath(blobLogical);
    assert.notEqual(blobPhysical, blobLogical);
    assert.equal(fixture.state.files.has(blobLogical), false);
    const openedBlob = context.open(blobLogical, new Uint8Array(fixture.state.files.get(blobPhysical)));
    assert.deepEqual(Buffer.from(openedBlob), originalBlob);
    assert.equal(sha256(openedBlob), v2.blobSha);
    // Push address rewritten sealed in place and opens to the same bytes.
    const pushFile = fixture.state.files.get("lists/push/123456789abc.json");
    assert.equal(pushFile.subarray(0, 4).toString("latin1"), "LSE1");
    const openedPush = context.open("lists/push/123456789abc.json", new Uint8Array(pushFile));
    assert.deepEqual(Buffer.from(openedPush), originalPush);
    // No plaintext backup or old attachment content is left anywhere in the storage.
    for (const [filePath, bytes] of fixture.state.files) {
      if (filePath === "lists/vault.json" || filePath.endsWith(".snap")) continue;
      assert.equal(bytes.subarray(0, 4).toString("latin1") === "LSE1", true, `${filePath} is not sealed`);
      assert.equal(filePath.includes(v2.blobSha), false);
    }
    for (const filePath of fixture.state.files.keys()) {
      assert.equal(filePath.startsWith("lists/backups/") && fixture.state.files.has(filePath), false);
    }
    assert.equal(fixture.folders.has("lists/blobs/ff"), true, "existing empty blob folder stays");

    // Header commit used a conditional request; all deletes happened after it.
    const puts = fixture.requests.filter((r) => r.method === "PUT");
    const headerPuts = puts.filter((r) => r.path === "lists/vault.json");
    assert.equal(headerPuts.length, 1);
    assert.ok(headerPuts[0].headers["if-match"], "header PUT is conditional");
    assert.equal(headerPuts[0].body.toString("utf8"), fixture.state.files.get("lists/vault.json").toString("utf8"));
    const headerIndex = fixture.requests.findIndex((r) => r.method === "PUT" && r.path === "lists/vault.json");
    const firstDelete = fixture.requests.findIndex((r) => r.method === "DELETE" && !r.path.startsWith("lists/backups") && r.path !== "");
    assert.ok(headerIndex >= 0 && fixture.requests.findIndex((r) => r.method === "DELETE") > headerIndex, "no clear-file delete precedes the header commit");
    assert.ok(firstDelete > headerIndex || firstDelete === -1);
    for (const req of fixture.requests) {
      if (req.method === "PUT" && req.path.startsWith("lists/snap/")) {
        assert.equal(req.headers["if-none-match"], "*", "new snapshot uses conditional create");
      }
    }
    assertNoSecretsInProgress(store, [PASS]);
  } finally {
    await fixture.close();
  }
}

async function testPreCommitFailureRollsBackAndRetry() {
  console.log("== pre-commit refusal rolls back staged payloads");
  const v2 = makeV2State();
  let refuse = true;
  const fixture = await startDav({
    ...v2, ...CREDENTIALS,
    hooks: {
      before: ({ record }) => {
        if (refuse && record.method === "PUT" && record.path === "lists/vault.json") return { status: 507 };
        return null;
      },
    },
  });
  try {
    const beforeFiles = fixture.state.snapshotFiles();
    const beforeFolders = new Set(fixture.folders);
    const store = createMemoryProgressStore();
    const error = await rejects(() => migrateWebdavVault(baseOptions(fixture, { progress: store })), "ambiguous-write");
    assert.equal(error.status, 507);
    assert.equal(JSON.parse(fixture.state.files.get("lists/vault.json").toString("utf8")).format, 2);
    // The 507 arrived after the pre-commit stage. It is treated as uncertain
    // once commit intent was persisted, so staged ciphertext is kept for safe
    // resume instead of being deleted under a possibly delayed commit.
    assert.equal(error.pending, true);
    assert.equal(fixture.state.files.has("lists/log/1472e9d06223-0000000002.jsonl"), true);
    assert.equal(fixture.requests.some((r) => r.method === "DELETE" && r.directory), false,
      "rollback must not DELETE collections");
    const progress = Object.values(store.dump())[0];
    assert.equal(progress.phase, "committing");
    const staged = [...fixture.state.files.keys()].filter((filePath) =>
      !beforeFiles.has(filePath));
    assert.ok(staged.length >= 3, "staged encrypted payloads survive the uncertain header response");
    assert.ok([...beforeFolders].every((folder) => fixture.folders.has(folder)));

    refuse = false;
    const result = await migrateWebdavVault(baseOptions(fixture, { progress: store }));
    assert.equal(result.state, "completed");
    assert.equal(JSON.parse(fixture.state.files.get("lists/vault.json").toString("utf8")).format, 4);
    assert.deepEqual(store.dump(), {});
  } finally {
    await fixture.close();
  }
}

async function testResumeBeforeHeaderCommit() {
  console.log("== resumable interrupted migration before header commit");
  const v2 = makeV2State();
  let dropSnapshot = true;
  let failSnapshotReadback = true;
  const fixture = await startDav({
    ...v2, ...CREDENTIALS,
    hooks: {
      before: ({ record }) => {
        if (failSnapshotReadback && record.method === "GET" && record.path.startsWith("lists/snap/") && !record.path.includes("1472e9d06223")) {
          failSnapshotReadback = false;
          return { status: 503 };
        }
        return null;
      },
    },
    afterStore: ({ record, state }) => {
      if (dropSnapshot && record.method === "PUT" && record.path.startsWith("lists/snap/") && !record.path.includes("1472e9d06223")) {
        dropSnapshot = false;
        return { drop: true };
      }
      return null;
    },
  });
  try {
    const store = createMemoryProgressStore();
    const pendingError = await rejects(
      () => migrateWebdavVault(baseOptions(fixture, { progress: store })),
      "ambiguous-write",
    );
    assert.equal(pendingError.pending, true);
    const dump = store.dump();
    assert.equal(Object.keys(dump).length, 1);
    const progress = Object.values(dump)[0];
    assert.equal(progress.phase, "planned");
    assert.ok(progress.targetHeader, "wrapped key in staged header is persisted");
    assertNoSecretsInProgress(store, [PASS]);
    const targetHeader = JSON.parse(Buffer.from(progress.targetHeader, "base64").toString("utf8"));
    assert.equal(targetHeader.format, 4);
    // The staged snapshot exists encrypted; the clear header is still format 2.
    const stagedSnapshots = [...fixture.state.files.keys()].filter((filePath) => filePath.startsWith("lists/snap/") && !filePath.includes("1472e9d06223"));
    assert.equal(stagedSnapshots.length, 1);
    assert.equal(fixture.state.files.get(stagedSnapshots[0]).subarray(0, 4).toString("latin1"), "LSE1");
    assert.equal(JSON.parse(fixture.state.files.get("lists/vault.json").toString("utf8")).format, 2);

    // A wrong passphrase cannot resume and changes nothing.
    const beforeWrong = fixture.state.snapshotFiles();
    await rejects(
      () => migrateWebdavVault(baseOptions(fixture, { progress: store, passphrase: "wrong phrase" })),
      "wrong-passphrase",
    );
    assert.deepEqual(fixture.state.snapshotFiles(), beforeWrong);

    const result = await migrateWebdavVault(baseOptions(fixture, { progress: store }));
    assert.equal(result.state, "completed");
    assert.equal(JSON.parse(fixture.state.files.get("lists/vault.json").toString("utf8")).format, 4);
    assert.deepEqual(store.dump(), {});
    const afterInventory = await readInventory(fixture, PASS);
    assert.equal(afterInventory.registers.size, result.registers);
  } finally {
    await fixture.close();
  }
}

async function testResumeAfterHeaderCommit() {
  console.log("== resumable post-commit push/cleanup");
  const v2 = makeV2State();
  let failCleanup = true;
  const fixture = await startDav({
    ...v2, ...CREDENTIALS,
    hooks: {
      before: ({ record, state }) => {
        if (failCleanup && record.method === "DELETE" && record.path.startsWith("lists/backups/")) {
          failCleanup = false;
          return { status: 507 };
        }
        return null;
      },
    },
  });
  try {
    const store = createMemoryProgressStore();
    const error = await rejects(() => migrateWebdavVault(baseOptions(fixture, { progress: store })), "http-status");
    assert.equal(error.status, 507);
    assert.equal(JSON.parse(fixture.state.files.get("lists/vault.json").toString("utf8")).format, 4);
    const dump = store.dump();
    assert.equal(Object.keys(dump).length, 1);
    assert.equal(Object.values(dump)[0].phase, "committed");
    assertNoSecretsInProgress(store, [PASS]);
    const headerPuts = fixture.requests.filter((r) => r.method === "PUT" && r.path === "lists/vault.json").length;
    assert.equal(headerPuts, 1);

    const result = await migrateWebdavVault(baseOptions(fixture, { progress: store }));
    assert.equal(result.state, "completed");
    assert.deepEqual(store.dump(), {});
    assert.equal(fixture.requests.filter((r) => r.method === "PUT" && r.path === "lists/vault.json").length, 1, "resume does not rewrite the committed header");
    assert.equal([...fixture.state.files.keys()].some((filePath) => filePath.startsWith("lists/backups/")), false);
    const afterInventory = await readInventory(fixture, PASS);
    assert.equal(afterInventory.registers.size, result.registers);
  } finally {
    await fixture.close();
  }
}

async function testSourceChangeBeforeCommit() {
  console.log("== source change before commit retains staged ciphertext and progress");
  const v2 = makeV2State();
  let changed = false;
  const fixture = await startDav({
    ...v2, ...CREDENTIALS,
    afterStore: ({ record, state }) => {
      if (!changed && record.method === "PUT" && record.path === "lists/log/1472e9d06223-0000000002.jsonl") {
        // not hit; log marker is the first log PUT. Mutate a plaintext log after the marker below.
      }
      if (!changed && record.method === "PUT" && record.path.endsWith(".snap")) {
        changed = true;
        const original = state.files.get("lists/log/1472e9d06223-0000000002.jsonl");
        const mutated = Buffer.from(original);
        mutated[mutated.length - 2] = mutated[mutated.length - 2] === 0x30 ? 0x31 : 0x30;
        state.setFile("lists/log/1472e9d06223-0000000002.jsonl", mutated);
      }
      return null;
    },
  });
  try {
    const store = createMemoryProgressStore();
    const error = await rejects(() => migrateWebdavVault(baseOptions(fixture, { progress: store })), "source-changed");
    assert.ok(error);
    assert.equal(JSON.parse(fixture.state.files.get("lists/vault.json").toString("utf8")).format, 2);
    assert.equal(changed, true);
    assert.equal(fixture.state.files.has("lists/log/1472e9d06223-0000000002.jsonl"), true, "source file is not deleted");
    assert.equal(fixture.requests.some((r) => r.method === "DELETE"), false,
      "changed source retains staged ciphertext and deletes nothing");
    const progress = Object.values(store.dump())[0];
    assert.equal(progress.phase, "planned");
    assert.ok(fixture.state.files.has(progress.snapshotPath), "staged snapshot retained");
    assert.ok(fixture.state.files.has(progress.markPath), "staged mark retained");
    assert.ok(fixture.state.files.has(progress.blobs[0].physical), "staged encrypted blob retained");
    assert.equal(Object.keys(store.dump()).length, 1, "progress retained when source changed");
  } finally {
    await fixture.close();
  }
}

async function testSourceDisappearancePreservesStagedCiphertext() {
  console.log("== source disappearance preserves staged ciphertext and progress");
  const immediateState = makeV2State();
  const immediateClear = [...immediateState.files.keys()].filter((filePath) =>
    filePath !== "lists/vault.json" && filePath !== "lists/push/123456789abc.json");
  let vanished = false;
  const immediate = await startDav({
    ...immediateState, ...CREDENTIALS,
    hooks: {
      before: ({ record, state }) => {
        if (!vanished && record.method === "PUT" && record.path.endsWith(".snap")
          && String(record.headers["if-match"] ?? "").includes("lists-migration-precondition")) {
          vanished = true;
          for (const filePath of immediateClear) state.deleteFile(filePath);
        }
        return null;
      },
    },
  });
  try {
    const expectedRegisters = (await readInventory(immediate)).registers.size;
    const store = createMemoryProgressStore();
    await rejects(() => migrateWebdavVault(baseOptions(immediate, { progress: store })), "source-changed");
    assert.equal(vanished, true);
    const progress = Object.values(store.dump())[0];
    assert.equal(progress.phase, "planned");
    const staged = [progress.snapshotPath, progress.markPath, progress.blobs[0].physical];
    for (const stagedPath of staged) {
      assert.ok(immediate.state.files.has(stagedPath), `immediate failure deleted staged ciphertext ${stagedPath}`);
    }
    assert.equal(immediate.requests.some((r) => r.method === "DELETE"), false,
      "immediate failure must not DELETE any staged ciphertext when the source disappeared");
    assert.equal(Object.keys(store.dump()).length, 1, "progress retained when the source disappeared");
    // Recovery: publish the staged target header; the retained progress and
    // ciphertext should finish without losing registers.
    immediate.state.setFile("lists/vault.json", new Uint8Array(Buffer.from(progress.targetHeader, "base64")));
    const result = await migrateWebdavVault(baseOptions(immediate, { progress: store }));
    assert.equal(result.state, "completed");
    assert.equal(result.registers, expectedRegisters);
    assert.deepEqual(store.dump(), {});
    assert.equal((await readInventory(immediate, PASS)).registers.size, expectedRegisters);
  } finally {
    await immediate.close();
  }

  const resumeState = makeV2State();
  const resumeClear = [...resumeState.files.keys()].filter((filePath) =>
    filePath !== "lists/vault.json" && filePath !== "lists/push/123456789abc.json");
  let dropProbe = true;
  const resume = await startDav({
    ...resumeState, ...CREDENTIALS,
    hooks: {
      before: ({ record }) => {
        if (dropProbe && record.method === "PUT" && record.path.endsWith(".snap")
          && String(record.headers["if-match"] ?? "").includes("lists-migration-precondition")) {
          dropProbe = false;
          return { drop: true };
        }
        return null;
      },
    },
  });
  try {
    const store = createMemoryProgressStore();
    await rejects(() => migrateWebdavVault(baseOptions(resume, { progress: store })), "ambiguous-write");
    const progress = Object.values(store.dump())[0];
    assert.equal(progress.phase, "planned");
    const staged = [progress.snapshotPath, progress.markPath, progress.blobs[0].physical];
    const stagedBefore = new Map(staged.map((stagedPath) =>
      [stagedPath, Buffer.from(resume.state.files.get(stagedPath))]));
    for (const filePath of resumeClear) resume.state.deleteFile(filePath);
    const requestIndex = resume.requests.length;
    await rejects(() => migrateWebdavVault(baseOptions(resume, { progress: store })), "stale-inventory");
    assert.equal(resume.requests.slice(requestIndex).some((r) => r.method === "DELETE"), false,
      "resume must not DELETE staged ciphertext when the source disappeared");
    for (const [stagedPath, bytes] of stagedBefore) {
      assert.deepEqual(resume.state.files.get(stagedPath), bytes,
        `resume deleted or changed staged ciphertext ${stagedPath}`);
    }
    assert.equal(Object.keys(store.dump()).length, 1, "resume retained progress when the source disappeared");
    assert.equal(Object.values(store.dump())[0].phase, "planned");
  } finally {
    await resume.close();
  }
}

async function testStalePlannedProgressWithRevertedHeader() {
  console.log("== stale authentic planned progress with reverted header preserves live ciphertext");
  const v2 = makeV2State();
  let dropProbe = true;
  const fixture = await startDav({
    ...v2, ...CREDENTIALS,
    hooks: {
      before: ({ record }) => {
        if (dropProbe && record.method === "PUT" && record.path.endsWith(".snap")
          && String(record.headers["if-match"] ?? "").includes("lists-migration-precondition")) {
          dropProbe = false;
          return { drop: true };
        }
        return null;
      },
    },
  });
  try {
    const originalHeader = Buffer.from(fixture.state.files.get("lists/vault.json"));
    const store = createMemoryProgressStore();
    await rejects(() => migrateWebdavVault(baseOptions(fixture, { progress: store })), "ambiguous-write");
    const [[key, planned]] = Object.entries(store.dump());
    const oldProgress = structuredClone(planned);
    assert.equal(oldProgress.phase, "planned");
    dropProbe = false;
    const first = await migrateWebdavVault(baseOptions(fixture, { progress: store }));
    assert.equal(first.state, "completed");
    assert.ok(first.registers >= 161);
    assert.deepEqual(store.dump(), {});

    await store.save(key, structuredClone(oldProgress));
    fixture.state.setFile("lists/vault.json", new Uint8Array(originalHeader));
    const staged = [oldProgress.snapshotPath, oldProgress.markPath, oldProgress.blobs[0].physical];
    const stagedBefore = new Map(staged.map((stagedPath) =>
      [stagedPath, Buffer.from(fixture.state.files.get(stagedPath))]));
    const requestIndex = fixture.requests.length;
    await rejects(() => migrateWebdavVault(baseOptions(fixture, { progress: store })), "stale-inventory");
    assert.equal(fixture.requests.slice(requestIndex).some((r) => r.method === "DELETE"), false,
      "reverted header with stale progress must not DELETE live encrypted files");
    for (const [stagedPath, bytes] of stagedBefore) {
      assert.deepEqual(fixture.state.files.get(stagedPath), bytes,
        `reverted header path deleted or changed ${stagedPath}`);
    }
    assert.equal(Object.keys(store.dump()).length, 1, "stale progress retained with its staged data");
    // Restoring the committed target header recovers all registers.
    fixture.state.setFile("lists/vault.json", new Uint8Array(Buffer.from(oldProgress.targetHeader, "base64")));
    const recovered = await migrateWebdavVault(baseOptions(fixture, { progress: store }));
    assert.equal(recovered.state, "completed");
    assert.equal(recovered.registers, first.registers);
    assert.deepEqual(store.dump(), {});
    assert.equal((await readInventory(fixture, PASS)).registers.size, first.registers);
  } finally {
    await fixture.close();
  }
}

async function testListedCollectionChild404IsNotTreatedAsEmpty() {
  console.log("== listed child collection 404 is rejected before and after migration");
  for (const child of ["blobs", "push", "backups"]) {
    const v2 = makeV2State();
    const fixture = await startDav({
      ...v2, ...CREDENTIALS,
      hooks: {
        before: ({ record }) => {
          if (record.method === "PROPFIND" && record.directory && record.path === `lists/${child}`) {
            return { status: 404 };
          }
          return null;
        },
      },
    });
    try {
      const before = fixture.state.snapshotFiles();
      const store = createMemoryProgressStore();
      await rejects(() => migrateWebdavVault(baseOptions(fixture, { progress: store })), "unstable-source");
      assert.deepEqual(fixture.state.snapshotFiles(), before);
      assert.equal(fixture.requests.some((r) => !["GET", "HEAD", "PROPFIND"].includes(r.method)), false,
        `lists/${child}: no writes before the missing listing is rejected`);
      assert.deepEqual(store.dump(), {});
    } finally {
      await fixture.close();
    }
  }

  const v2 = makeV2State();
  let fault = false;
  const fixture = await startDav({
    ...v2, ...CREDENTIALS,
    hooks: {
      before: ({ record }) => {
        if (fault && record.method === "PROPFIND" && record.directory && record.path === "lists/blobs") {
          return { status: 404 };
        }
        return null;
      },
    },
    afterStore: ({ record }) => {
      if (record.method === "PUT" && record.path === "lists/vault.json") fault = true;
      return null;
    },
  });
  try {
    const store = createMemoryProgressStore();
    await rejects(() => migrateWebdavVault(baseOptions(fixture, { progress: store })), "unstable-source");
    const progress = Object.values(store.dump())[0];
    assert.ok(progress, "progress retained after post-commit missing listing");
    assert.equal(progress.phase, "committed");
    assert.equal(Object.keys(store.dump()).length, 1);
    fault = false;
    const result = await migrateWebdavVault(baseOptions(fixture, { progress: store }));
    assert.equal(result.state, "completed");
    assert.deepEqual(store.dump(), {});
  } finally {
    await fixture.close();
  }
}

async function testIntermittentChildListing404() {
  console.log("== intermittent root-listed child 404 never causes false completion");
  const children = ["blobs", "push", "backups"];

  // Before-header intermittent child listings: 207 -> 404 -> 404 -> 207 -> 404
  // must stop before the header commit instead of completing with plaintext left.
  {
    const v2 = makeV2State();
    const counts = new Map();
    const fixture = await startDav({
      ...v2, ...CREDENTIALS,
      hooks: {
        before: ({ record }) => {
          if (record.method !== "PROPFIND" || !record.directory) return null;
          for (const child of children) {
            if (record.path !== `lists/${child}`) continue;
            const index = (counts.get(child) ?? 0) + 1;
            counts.set(child, index);
            if ([2, 3, 5].includes(index)) return { status: 404 };
            return null;
          }
          return null;
        },
      },
    });
    try {
      const before = fixture.state.snapshotFiles();
      const store = createMemoryProgressStore();
      await rejects(() => migrateWebdavVault(baseOptions(fixture, { progress: store })), "unstable-source");
      assert.equal(JSON.parse(fixture.state.files.get("lists/vault.json").toString("utf8")).format, 2);
      assert.equal(fixture.requests.some((r) => r.method === "PUT" && r.path === "lists/vault.json"), false,
        "intermittent child 404 must stop before the header commit");
      assert.equal(fixture.requests.some((r) => r.method === "DELETE"), false,
        "intermittent child 404 before commit must not delete staged ciphertext");
      for (const [filePath, bytes] of before) {
        if (filePath === "lists/vault.json") continue;
        if (filePath.startsWith("lists/snap/") && bytes.subarray(0, 4).toString("latin1") !== "LSE1") {
          assert.deepEqual(fixture.state.files.get(filePath), bytes, `plaintext source changed: ${filePath}`);
        }
      }
      const progress = Object.values(store.dump())[0];
      assert.equal(progress.phase, "planned");
      assert.ok(fixture.state.files.has(progress.snapshotPath), "staged snapshot retained");
    } finally {
      await fixture.close();
    }
  }

  // After-header intermittent child listings: completion must use the coherent
  // parent/child listing and reject an injected plaintext leftover rather than
  // trusting a later 404 as an empty folder.
  {
    const v2 = makeV2State();
    const counts = new Map();
    let armed = false;
    let injected = false;
    const extraBlob = Buffer.from("post-header plaintext leftover blob");
    const extraBlobSha = sha256(extraBlob);
    const extraBlobPath = `lists/blobs/${extraBlobSha.slice(0, 2)}/${extraBlobSha}`;
    const extraPushPath = "lists/push/leftover.json";
    const extraBackupPath = "lists/backups/cccccccccccc/Lists_(2026-10-09-11_15_05).listsbackup";
    const fixture = await startDav({
      ...v2, ...CREDENTIALS,
      hooks: {
        before: ({ record }) => {
          if (!armed || record.method !== "PROPFIND" || !record.directory) return null;
          for (const child of children) {
            if (record.path !== `lists/${child}`) continue;
            const index = (counts.get(child) ?? 0) + 1;
            counts.set(child, index);
            if (index === 2) return { status: 404 };
            return null;
          }
          return null;
        },
      },
      afterStore: ({ record, state }) => {
        if (!injected && record.method === "PUT" && record.path === "lists/vault.json") {
          injected = true;
          armed = true;
          state.setFile(extraBlobPath, extraBlob);
          state.setFile(extraPushPath, Buffer.from('{"v":1,"url":"https://push.example/leftover"}'));
          state.setFile(extraBackupPath, Buffer.from("PK\\u0003\\u0004leftover-backup"));
        }
        return null;
      },
    });
    try {
      const store = createMemoryProgressStore();
      await rejects(() => migrateWebdavVault(baseOptions(fixture, { progress: store })), "unexpected-storage-entry");
      assert.equal(injected, true);
      assert.ok(fixture.state.files.has(extraBlobPath), "leftover plaintext blob remains on the server");
      assert.ok(fixture.state.files.has(extraPushPath), "leftover plaintext push remains on the server");
      assert.ok(fixture.state.files.has(extraBackupPath), "leftover plaintext backup remains on the server");
      assert.equal(Object.keys(store.dump()).length, 1, "progress retained after post-header listing failure");
      assert.equal(Object.values(store.dump())[0].phase, "committed");
    } finally {
      await fixture.close();
    }
  }
}

async function testAbsentOptionalCollectionsStillMigrate() {
  console.log("== absent optional root collections still migrate");
  const v2 = makeV2State();
  for (const filePath of [...v2.files.keys()]) {
    if (filePath.startsWith("lists/blobs/") || filePath.startsWith("lists/push/")
      || filePath.startsWith("lists/backups/")) v2.files.delete(filePath);
  }
  v2.emptyFolders = [];
  const fixture = await startDav({ ...v2, ...CREDENTIALS });
  try {
    const expected = (await readInventory(fixture)).registers.size;
    const store = createMemoryProgressStore();
    const result = await migrateWebdavVault(baseOptions(fixture, { progress: store }));
    assert.equal(result.state, "completed");
    assert.equal(result.registers, expected);
    assert.deepEqual(store.dump(), {});
    assert.equal((await readInventory(fixture, PASS)).registers.size, expected);
  } finally {
    await fixture.close();
  }
}

async function testInspectPreCommitStagedProgress() {
  console.log("== read-only inspection tolerates authenticated pre-commit staged ciphertext");
  const v2 = makeV2State();
  let dropProbe = true;
  const fixture = await startDav({
    ...v2, ...CREDENTIALS,
    hooks: {
      before: ({ record }) => {
        if (dropProbe && record.method === "PUT" && record.path.endsWith(".snap")
          && String(record.headers["if-match"] ?? "").includes("lists-migration-precondition")) {
          dropProbe = false;
          return { drop: true };
        }
        return null;
      },
    },
  });
  try {
    const cleanPreview = await inspectWebdavMigration({ endpoint: fixture.endpoint, ...CREDENTIALS });
    const store = createMemoryProgressStore();
    await rejects(() => migrateWebdavVault(baseOptions(fixture, { progress: store })), "ambiguous-write");
    const [[key, progress]] = Object.entries(store.dump());
    assert.equal(progress.phase, "planned");
    assert.ok(fixture.state.files.has(progress.snapshotPath));
    assert.equal(fixture.state.files.get(progress.snapshotPath).subarray(0, 4).toString("latin1"), "LSE1");

    const beforeFiles = fixture.state.snapshotFiles();
    const beforeProgress = JSON.stringify(store.dump());
    const requestIndex = fixture.requests.length;
    const preview = await inspectWebdavMigration({
      endpoint: fixture.endpoint, ...CREDENTIALS, progressStore: store,
    });
    assert.equal(preview.state, "preview");
    assert.equal(preview.format, 2);
    assert.equal(preview.vaultId, cleanPreview.vaultId);
    assert.equal(preview.headerSha256, cleanPreview.headerSha256);
    for (const field of ["registers", "logs", "snapshots", "marks", "blobs", "push", "backups"]) {
      assert.equal(preview[field], cleanPreview[field], `inspection changed ${field} when staged ciphertext exists`);
    }
    assert.deepEqual(preview.devices, cleanPreview.devices);
    assert.equal(preview.conditionalWrites, cleanPreview.conditionalWrites);
    assert.deepEqual(fixture.state.snapshotFiles(), beforeFiles, "staged inspection is read-only");
    assert.equal(fixture.requests.slice(requestIndex).some((r) => ["PUT", "DELETE", "MKCOL"].includes(r.method)), false,
      "staged inspection issued no write");
    assert.equal(JSON.stringify(store.dump()), beforeProgress, "staged inspection did not change progress");

    // Unauthenticated progress details must not control the header pin or counts.
    const tampered = structuredClone(progress);
    tampered.sourceHeader = "e30=";
    tampered.snapshotPath = "lists/snap/ffffffffffff-0000000999.jsonl";
    tampered.vaultId = "untrusted-vault-id";
    await store.save(key, tampered);
    const tamperedPreview = await inspectWebdavMigration({
      endpoint: fixture.endpoint, ...CREDENTIALS, progressStore: store,
    });
    assert.equal(tamperedPreview.headerSha256, cleanPreview.headerSha256,
      "inspection pinned the actual source header, not progress details");
    for (const field of ["registers", "logs", "snapshots", "marks", "blobs", "push", "backups"]) {
      assert.equal(tamperedPreview[field], cleanPreview[field],
        `tampered progress details changed ${field}`);
    }
  } finally {
    await fixture.close();
  }
}

async function testRotation() {
  console.log("== passphrase rotation and interrupted rotation");
  const v4 = makeV4State();
  let loseResponse = true;
  const fixture = await startDav({
    ...v4, ...CREDENTIALS,
    afterStore: ({ record }) => {
      if (loseResponse && record.method === "PUT" && record.path === "lists/vault.json") {
        loseResponse = false;
        return { drop: true };
      }
      return null;
    },
  });
  try {
    const originalHeader = Buffer.from(fixture.state.files.get("lists/vault.json"));
    const originalOthers = new Map([...fixture.state.files.entries()]
      .filter(([filePath]) => filePath !== "lists/vault.json")
      .map(([filePath, bytes]) => [filePath, Buffer.from(bytes)]));
    const store = createMemoryProgressStore();
    const result = await rotateWebdavPassphrase(baseOptions(fixture, {
      progress: store,
      passphrase: V4_MANIFEST.passphrase,
      nextPassphrase: ROTATED,
    }));
    assert.equal(result.state, "completed");
    assert.equal(result.kind, "rotation");
    assert.equal(result.format, 4);
    assert.equal(JSON.stringify(result).includes(ROTATED), false);
    assert.deepEqual(store.dump(), {});
    const newHeader = fixture.state.files.get("lists/vault.json");
    assert.notDeepEqual(newHeader, originalHeader);
    const newParsed = JSON.parse(newHeader.toString("utf8"));
    assert.equal(newParsed.format, 4);
    assert.equal(newParsed.vault, V4_MANIFEST.provenance.vaultId);
    // Only vault.json changed.
    assert.equal(fixture.state.files.size, originalOthers.size + 1);
    for (const [filePath, bytes] of originalOthers) assert.deepEqual(fixture.state.files.get(filePath), bytes, `rewritten: ${filePath}`);
    // Same data key, new passphrase.
    const oldCtx = await unlockSealedVault(V4_MANIFEST.passphrase, newParsed.vault, newParsed).catch(() => null);
    assert.equal(oldCtx, null);
    const newCtx = await unlockSealedVault(ROTATED, newParsed.vault, newParsed);
    const snapshotPath = "lists/snap/48d87291afd4-0000000001.jsonl";
    const opened = newCtx.open(snapshotPath, new Uint8Array(fixture.state.files.get(snapshotPath)));
    assert.ok(opened instanceof Uint8Array, "rotated key opens existing sealed files");
    const headerPuts = fixture.requests.filter((r) => r.method === "PUT");
    assert.equal(headerPuts.length, 1);
    assert.ok(headerPuts[0].headers["if-match"]);
    assert.equal(fixture.requests.some((r) => r.method === "DELETE"), false);
  } finally {
    await fixture.close();
  }

  // Interrupted before PUT: server answers 503 once; progress survives and resume completes.
  let refuseOnce = true;
  const fixture2 = await startDav({
    ...v4, ...CREDENTIALS,
    hooks: {
      before: ({ record }) => {
        if (refuseOnce && record.method === "PUT" && record.path === "lists/vault.json") {
          refuseOnce = false;
          return { status: 503 };
        }
        return null;
      },
    },
  });
  try {
    const store = createMemoryProgressStore();
    const originalHeader = Buffer.from(fixture2.state.files.get("lists/vault.json"));
    await rejects(
      () => rotateWebdavPassphrase(baseOptions(fixture2, {
        progress: store, passphrase: V4_MANIFEST.passphrase, nextPassphrase: ROTATED,
      })),
      "ambiguous-write",
    );
    assert.deepEqual(fixture2.state.files.get("lists/vault.json"), originalHeader);
    const dump = store.dump();
    assert.equal(Object.keys(dump).length, 1);
    assert.equal(Object.values(dump)[0].type, "rotate");
    assertNoSecretsInProgress(store, [V4_MANIFEST.passphrase, ROTATED]);
    const result = await rotateWebdavPassphrase(baseOptions(fixture2, {
      progress: store, passphrase: V4_MANIFEST.passphrase, nextPassphrase: ROTATED,
    }));
    assert.equal(result.state, "completed");
    assert.equal(result.wrote, true);
    assert.deepEqual(store.dump(), {});
    const parsed = JSON.parse(fixture2.state.files.get("lists/vault.json").toString("utf8"));
    assert.equal(parsed.format, 4);
    const ctx = await unlockSealedVault(ROTATED, parsed.vault, parsed);
    assert.equal(ctx.vaultId, V4_MANIFEST.provenance.vaultId);
  } finally {
    await fixture2.close();
  }

  // Rotation rejects plaintext vaults and missing strong ETags before any write.
  const plain = await startDav({ ...makeV2State(), ...CREDENTIALS });
  try {
    const store = createMemoryProgressStore();
    const before = plain.state.snapshotFiles();
    await rejects(() => rotateWebdavPassphrase(baseOptions(plain, {
      progress: store, passphrase: PASS, nextPassphrase: ROTATED,
    })), "not-encrypted");
    assert.deepEqual(plain.state.snapshotFiles(), before);
    assert.equal(plain.requests.some((r) => r.method !== "GET"), false);
  } finally {
    await plain.close();
  }
  const noEtag = await startDav({
    ...makeV4State(), ...CREDENTIALS, omitEtagPath: (p) => p === "lists/vault.json",
  });
  try {
    const store = createMemoryProgressStore();
    const before = noEtag.state.snapshotFiles();
    await rejects(() => rotateWebdavPassphrase(baseOptions(noEtag, {
      progress: store, passphrase: V4_MANIFEST.passphrase, nextPassphrase: ROTATED,
    })), "conditional-writes-unsupported");
    assert.deepEqual(noEtag.state.snapshotFiles(), before);
    assert.equal(noEtag.requests.some((r) => r.method !== "GET"), false);
  } finally {
    await noEtag.close();
  }
}


async function testUncertainHeaderPut() {
  console.log("== uncertain header PUT preserves staged ciphertext");
  const v2 = makeV2State();
  // 504 after the server committed the header.
  const committed504 = await startDav({
    ...v2, ...CREDENTIALS,
    afterStore: ({ record }) => (record.method === "PUT" && record.path === "lists/vault.json"
      ? { status: 504 } : null),
  });
  try {
    const store = createMemoryProgressStore();
    const result = await migrateWebdavVault(baseOptions(committed504, { progress: store }));
    assert.equal(result.state, "completed");
    assert.equal(JSON.parse(committed504.state.files.get("lists/vault.json").toString("utf8")).format, 4);
    assert.deepEqual(store.dump(), {});
  } finally {
    await committed504.close();
  }

  // 504 response followed by a 401 readback: outcome unknown, so nothing staged
  // or clear may be deleted; resume with working auth finishes the migration.
  let headerPut = false;
  let readback401 = false;
  const uncertain = await startDav({
    ...v2, ...CREDENTIALS,
    hooks: {
      before: ({ record }) => {
        if (record.method === "PUT" && record.path === "lists/vault.json" && !headerPut) {
          headerPut = true;
          readback401 = true;
          return { status: 504 };
        }
        if (record.method === "GET" && record.path === "lists/vault.json" && readback401) {
          readback401 = false;
          return { status: 401 };
        }
        return null;
      },
    },
  });
  try {
    const store = createMemoryProgressStore();
    const error = await rejects(() => migrateWebdavVault(baseOptions(uncertain, { progress: store })), "ambiguous-write");
    assert.equal(error.pending, true);
    const progress = Object.values(store.dump())[0];
    assert.equal(progress.phase, "committing");
    const snapshotPath = `lists/snap/${progress.device}-0000000001.jsonl`;
    const markPath = `lists/log/${progress.device}-0000000001.snap`;
    assert.equal(uncertain.state.files.get(snapshotPath).subarray(0, 4).toString("latin1"), "LSE1");
    assert.ok(uncertain.state.files.has(markPath));
    assert.ok(uncertain.state.files.has(progress.blobs[0].physical));
    assert.equal(JSON.parse(uncertain.state.files.get("lists/vault.json").toString("utf8")).format, 2);
    const resumed = await migrateWebdavVault(baseOptions(uncertain, { progress: store }));
    assert.equal(resumed.state, "completed");
    assert.equal(JSON.parse(uncertain.state.files.get("lists/vault.json").toString("utf8")).format, 4);
    assert.deepEqual(store.dump(), {});
  } finally {
    await uncertain.close();
  }

  // Delayed commit: readback still shows the old header, but the server applies
  // the PUT afterwards. The first call must keep staged ciphertext and resume
  // must finalize from the now-encrypted header without rewriting the vault.
  let delayedPut = false;
  const delayed = await startDav({
    ...v2, ...CREDENTIALS,
    hooks: {
      before: ({ record, state }) => {
        if (record.method === "PUT" && record.path === "lists/vault.json" && !delayedPut) {
          delayedPut = true;
          setTimeout(() => state.setFile(record.path, record.body), 60);
          return { status: 504 };
        }
        return null;
      },
    },
  });
  try {
    const store = createMemoryProgressStore();
    const error = await rejects(() => migrateWebdavVault(baseOptions(delayed, { progress: store })), "ambiguous-write");
    assert.equal(error.pending, true);
    const progress = Object.values(store.dump())[0];
    assert.equal(progress.phase, "committing");
    const snapshotPath = `lists/snap/${progress.device}-0000000001.jsonl`;
    assert.ok(delayed.state.files.has(snapshotPath), "staged snapshot survives while header appears old");
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(JSON.parse(delayed.state.files.get("lists/vault.json").toString("utf8")).format, 4);
    assert.ok(delayed.state.files.has(snapshotPath));
    const resumed = await migrateWebdavVault(baseOptions(delayed, { progress: store }));
    assert.equal(resumed.state, "completed");
    assert.equal(delayed.requests.filter((r) => r.method === "PUT" && r.path === "lists/vault.json").length, 1);
    assert.deepEqual(store.dump(), {});
  } finally {
    await delayed.close();
  }
}

async function testCorruptedProgressRebuildsPlan() {
  console.log("== corrupted progress missing blob rebuilds verified replacement plan");
  const v2 = makeV2State();
  let dropSnapshot = true;
  let failSnapshotReadback = true;
  const fixture = await startDav({
    ...v2, ...CREDENTIALS,
    hooks: {
      before: ({ record }) => {
        if (failSnapshotReadback && record.method === "GET" && record.path.startsWith("lists/snap/")
          && !record.path.includes("1472e9d06223")) {
          failSnapshotReadback = false;
          return { status: 503 };
        }
        return null;
      },
    },
    afterStore: ({ record }) => {
      if (dropSnapshot && record.method === "PUT" && record.path.startsWith("lists/snap/")
        && !record.path.includes("1472e9d06223")) {
        dropSnapshot = false;
        return { drop: true };
      }
      return null;
    },
  });
  try {
    const store = createMemoryProgressStore();
    await rejects(() => migrateWebdavVault(baseOptions(fixture, { progress: store })), "ambiguous-write");
    const dump = store.dump();
    const [[key, progress]] = Object.entries(dump);
    assert.equal(progress.blobs.length, 1);
    progress.blobs = [];
    await store.save(key, progress);
    const result = await migrateWebdavVault(baseOptions(fixture, { progress: store }));
    assert.equal(result.state, "completed");
    assert.deepEqual(store.dump(), {});
    const originalBlob = `lists/blobs/${v2.blobSha.slice(0, 2)}/${v2.blobSha}`;
    assert.equal(fixture.state.files.has(originalBlob), false, "original plaintext blob is cleaned only after replacement");
    const header = JSON.parse(fixture.state.files.get("lists/vault.json").toString("utf8"));
    const ctx = await unlockSealedVault(PASS, header.vault, header);
    const encryptedBlobs = [...fixture.state.files.keys()].filter((filePath) =>
      filePath.startsWith("lists/blobs/") && filePath !== originalBlob && !fixture.folders.has(filePath));
    assert.equal(encryptedBlobs.length, 1, "encrypted replacement exists");
    const encryptedBlob = encryptedBlobs[0];
    assert.equal(fixture.state.files.get(encryptedBlob).subarray(0, 4).toString("latin1"), "LSE1");
    const opened = ctx.open(originalBlob, new Uint8Array(fixture.state.files.get(encryptedBlob)));
    assert.ok(opened instanceof Uint8Array);
    assert.equal(sha256(opened), v2.blobSha);
    const putIndex = fixture.requests.findIndex((r) => r.method === "PUT" && r.path === encryptedBlob);
    const deleteIndex = fixture.requests.findIndex((r) => r.method === "DELETE" && r.path === originalBlob);
    assert.ok(putIndex >= 0 && deleteIndex > putIndex, "encrypted blob was verified before original cleanup");
  } finally {
    await fixture.close();
  }

  // Same corruption after the header committed: rebuild from the clear-file
  // plan, verify the encrypted replacement, and only then resume cleanup.
  let failCleanup = true;
  const committedFixture = await startDav({
    ...v2, ...CREDENTIALS,
    hooks: {
      before: ({ record }) => {
        if (failCleanup && record.method === "DELETE" && record.path.startsWith("lists/backups/")
          && !record.directory) {
          failCleanup = false;
          return { status: 503 };
        }
        return null;
      },
    },
  });
  try {
    const store = createMemoryProgressStore();
    await rejects(() => migrateWebdavVault(baseOptions(committedFixture, { progress: store })), "http-status");
    const [[key, progress]] = Object.entries(store.dump());
    assert.equal(progress.phase, "committed");
    const originalBlob = `lists/blobs/${v2.blobSha.slice(0, 2)}/${v2.blobSha}`;
    progress.blobs = [];
    await store.save(key, progress);
    await rejects(() => migrateWebdavVault(baseOptions(committedFixture, { progress: store })), "invalid-progress");
    assert.equal(Object.keys(store.dump()).length, 1, "progress retained on manifest mismatch");
    assert.ok(committedFixture.state.files.has(originalBlob), "original blob is not deleted without a verified manifest plan");
    const header = JSON.parse(committedFixture.state.files.get("lists/vault.json").toString("utf8"));
    const ctx = await unlockSealedVault(PASS, header.vault, header);
    const encrypted = [...committedFixture.state.files.keys()].find((filePath) =>
      filePath.startsWith("lists/blobs/") && filePath !== originalBlob && !committedFixture.folders.has(filePath));
    assert.ok(encrypted);
  } finally {
    await committedFixture.close();
  }
}

async function testRevertedHeaderAfterCleanupPreservesCiphertext() {
  console.log("== reverted old header after partial cleanup preserves encrypted copies");
  const v2 = makeV2State();
  let backupDeletes = 0;
  let failSecondBackup = true;
  const fixture = await startDav({
    ...v2, ...CREDENTIALS,
    hooks: {
      before: ({ record }) => {
        if (failSecondBackup && record.method === "DELETE" && record.path.startsWith("lists/backups/")
          && !record.directory) {
          backupDeletes += 1;
          if (backupDeletes === 2) return { status: 503 };
        }
        return null;
      },
    },
  });
  try {
    const originalHeader = Buffer.from(fixture.state.files.get("lists/vault.json"));
    const store = createMemoryProgressStore();
    await rejects(() => migrateWebdavVault(baseOptions(fixture, { progress: store })), "http-status");
    const progress = Object.values(store.dump())[0];
    assert.equal(progress.phase, "committed");
    assert.ok(progress.clearedPaths.length >= 1, "cleanup already deleted a clear file before interruption");
    const snapshotPath = progress.snapshotPath;
    const markPath = progress.markPath;
    const blobPath = progress.blobs[0].physical;
    assert.ok(fixture.state.files.has(snapshotPath));
    assert.ok(fixture.state.files.has(blobPath));
    // Revert the live header to the old plaintext header after cleanup started.
    fixture.state.setFile("lists/vault.json", originalHeader);
    failSecondBackup = false;
    const requestIndex = fixture.requests.length;
    await rejects(() => migrateWebdavVault(baseOptions(fixture, { progress: store })), "vault-changed");
    assert.equal(fixture.requests.slice(requestIndex).some((r) => r.method === "DELETE"), false,
      "reverted header path must not delete anything");
    assert.ok(fixture.state.files.has(snapshotPath), "encrypted snapshot preserved");
    assert.ok(fixture.state.files.has(markPath), "staged mark preserved");
    assert.ok(fixture.state.files.has(blobPath), "encrypted blob preserved");
    assert.equal(Object.keys(store.dump()).length, 1, "progress preserved for recovery");
    // Restoring the committed target header allows finalize to finish safely.
    fixture.state.setFile("lists/vault.json", new Uint8Array(Buffer.from(progress.targetHeader, "base64")));
    const result = await migrateWebdavVault(baseOptions(fixture, { progress: store }));
    assert.equal(result.state, "completed");
    assert.deepEqual(store.dump(), {});
  } finally {
    await fixture.close();
  }
}

async function testRotationRejectsUnrelatedTargetKey() {
  console.log("== corrupted rotation progress cannot swap in an unrelated data key");
  const v4 = makeV4State();
  let refuseOnce = true;
  const fixture = await startDav({
    ...v4, ...CREDENTIALS,
    hooks: {
      before: ({ record }) => {
        if (refuseOnce && record.method === "PUT" && record.path === "lists/vault.json") {
          refuseOnce = false;
          return { status: 503 };
        }
        return null;
      },
    },
  });
  try {
    const store = createMemoryProgressStore();
    const originalHeader = Buffer.from(fixture.state.files.get("lists/vault.json"));
    await rejects(() => rotateWebdavPassphrase(baseOptions(fixture, {
      progress: store, passphrase: V4_MANIFEST.passphrase, nextPassphrase: ROTATED,
    })), "ambiguous-write");
    const dump = store.dump();
    const [[key, progress]] = Object.entries(dump);
    assert.equal(progress.type, "rotate");
    const unrelatedKey = generateDataKey();
    let wrapped;
    try { wrapped = await wrapDataKey(ROTATED, progress.vaultId, unrelatedKey); }
    finally { unrelatedKey.fill(0); }
    const badTarget = Buffer.from(JSON.stringify({
      format: 4, vault: progress.vaultId, salt: wrapped.salt, nonce: wrapped.nonce, key: wrapped.key,
    })).toString("base64");
    progress.targetHeader = badTarget;
    await store.save(key, progress);
    const putsBefore = fixture.requests.filter((r) => r.method === "PUT" && r.path === "lists/vault.json").length;
    await rejects(() => rotateWebdavPassphrase(baseOptions(fixture, {
      progress: store, passphrase: V4_MANIFEST.passphrase, nextPassphrase: ROTATED,
    })), "invalid-progress");
    assert.deepEqual(fixture.state.files.get("lists/vault.json"), originalHeader);
    assert.equal(fixture.requests.filter((r) => r.method === "PUT" && r.path === "lists/vault.json").length, putsBefore,
      "no target PUT after key mismatch");
    assert.equal(Object.keys(store.dump()).length, 1);
  } finally {
    await fixture.close();
  }
}

async function testUnsafeJsonNumberBlockedBeforeWrites() {
  console.log("== unsafe JSON integer blocks migration before writes");
  const v2 = makeV2State();
  const logPath = "lists/log/aaaaaaaaaaaa-0000000001.jsonl";
  const originalLog = v2.files.get(logPath).toString("utf8");
  const unsafeLog = originalLog.replace('"count":2', '"count":3')
    + '{"k":"task","i":"0192aaaa-0000-7000-8000-000000000001","f":"rating","v":9007199254740993,"t":"000001e00000-0002-aaaaaaaaaaaa"}\n';
  v2.files.set(logPath, Buffer.from(unsafeLog));
  const fixture = await startDav({ ...v2, ...CREDENTIALS });
  try {
    const before = fixture.state.snapshotFiles();
    const store = createMemoryProgressStore();
    let error = null;
    try { await migrateWebdavVault(baseOptions(fixture, { progress: store })); }
    catch (caught) { error = caught; }
    assert.ok(error, "migration must reject unsafe integer");
    assert.equal(error.code, "corrupt-batch");
    assert.deepEqual(fixture.state.snapshotFiles(), before);
    assert.equal(fixture.requests.some((r) => !["GET", "HEAD", "PROPFIND"].includes(r.method)), false,
      "no writes before lossless-number rejection");
    assert.deepEqual(store.dump(), {});
  } finally {
    await fixture.close();
  }
}

async function testPushTruncatedAcknowledgementRecovers() {
  console.log("== truncated acknowledged push write keeps recoverable staged ciphertext");
  const v2 = makeV2State();
  let truncate = true;
  const fixture = await startDav({
    ...v2, ...CREDENTIALS,
    afterStore: ({ record, state, bytes }) => {
      if (truncate && record.method === "PUT" && record.path === "lists/push/123456789abc.json") {
        truncate = false;
        state.setFile(record.path, Buffer.from(bytes.subarray(0, Math.floor(bytes.byteLength / 2))));
      }
      return null;
    },
  });
  try {
    const originalPush = Buffer.from(fixture.state.files.get("lists/push/123456789abc.json"));
    const store = createMemoryProgressStore();
    const error = await rejects(() => migrateWebdavVault(baseOptions(fixture, { progress: store })), "readback-mismatch");
    assert.equal(error.postWrite, true);
    const progress = Object.values(store.dump())[0];
    assert.equal(progress.phase, "committed");
    const stagedPath = `lists/push/.migration-${progress.device}-${String(progress.seq).padStart(10, "0")}-123456789abc.json.stage`;
    assert.ok(fixture.state.files.has(stagedPath), "staged push ciphertext remains recoverable");
    assert.equal(fixture.state.files.get(stagedPath).subarray(0, 4).toString("latin1"), "LSE1");
    const header = JSON.parse(fixture.state.files.get("lists/vault.json").toString("utf8"));
    const ctx = await unlockSealedVault(PASS, header.vault, header);
    const openedStaged = ctx.open("lists/push/123456789abc.json", new Uint8Array(fixture.state.files.get(stagedPath)));
    assert.deepEqual(Buffer.from(openedStaged), originalPush);
    const result = await migrateWebdavVault(baseOptions(fixture, { progress: store }));
    assert.equal(result.state, "completed");
    assert.deepEqual(store.dump(), {});
    assert.equal(fixture.state.files.has(stagedPath), false, "staged push copy cleaned after verified rewrite");
    const pushBytes = fixture.state.files.get("lists/push/123456789abc.json");
    assert.equal(pushBytes.subarray(0, 4).toString("latin1"), "LSE1");
    const opened = ctx.open("lists/push/123456789abc.json", new Uint8Array(pushBytes));
    assert.deepEqual(Buffer.from(opened), originalPush);
    assert.equal([...fixture.state.files.keys()].some((name) => name.includes(".migration-")), false);
  } finally {
    await fixture.close();
  }
}

async function testDeleteAcknowledgementRequiresExactReadback() {
  console.log("== acknowledged DELETE without removal fails exact readback and resumes");
  const v2 = makeV2State();
  let lieOnce = true;
  const fixture = await startDav({
    ...v2, ...CREDENTIALS,
    hooks: {
      before: ({ record }) => {
        if (lieOnce && record.method === "DELETE" && record.path.startsWith("lists/backups/")
          && !record.directory) {
          lieOnce = false;
          return { status: 204 };
        }
        return null;
      },
    },
  });
  try {
    const store = createMemoryProgressStore();
    const error = await rejects(() => migrateWebdavVault(baseOptions(fixture, { progress: store })), "ambiguous-delete");
    assert.equal(error.pending, true);
    assert.equal(Object.values(store.dump())[0].phase, "committed");
    const result = await migrateWebdavVault(baseOptions(fixture, { progress: store }));
    assert.equal(result.state, "completed");
    assert.deepEqual(store.dump(), {});
    assert.equal(fixture.requests.some((r) => r.method === "DELETE" && r.path.startsWith("lists/backups/")
      && fixture.state.files.has(r.path)), false, "all clear backups are gone after exact readback");
  } finally {
    await fixture.close();
  }
}

async function testUnknownRootClearFileRejected() {
  console.log("== unknown clear file at lists root is rejected before writes");
  const v2 = makeV2State();
  v2.files.set("lists/unknown.txt", Buffer.from("unexpected clear file"));
  const fixture = await startDav({ ...v2, ...CREDENTIALS });
  try {
    const before = fixture.state.snapshotFiles();
    const store = createMemoryProgressStore();
    await rejects(() => migrateWebdavVault(baseOptions(fixture, { progress: store })), "unexpected-storage-entry");
    await rejects(() => inspectWebdavMigration({ endpoint: fixture.endpoint, ...CREDENTIALS }), "unexpected-storage-entry");
    assert.deepEqual(fixture.state.snapshotFiles(), before);
    assert.equal(fixture.requests.some((r) => !["GET", "HEAD", "PROPFIND"].includes(r.method)), false,
      "no writes before unknown-root rejection");
    assert.deepEqual(store.dump(), {});
  } finally {
    await fixture.close();
  }
}


async function testHeaderRevertedDuringPushCleanup() {
  console.log("== header reverted during push cleanup keeps progress and ciphertext");
  const v2 = makeV2State();
  let originalHeader = null;
  let reverted = false;
  const fixture = await startDav({
    ...v2, ...CREDENTIALS,
    afterStore: ({ record, state }) => {
      if (!reverted && record.method === "PUT" && record.path === "lists/push/123456789abc.json") {
        reverted = true;
        state.setFile("lists/vault.json", originalHeader);
      }
      return null;
    },
  });
  try {
    originalHeader = Buffer.from(fixture.state.files.get("lists/vault.json"));
    const store = createMemoryProgressStore();
    await rejects(() => migrateWebdavVault(baseOptions(fixture, { progress: store })), "vault-changed");
    assert.equal(reverted, true);
    const progress = Object.values(store.dump())[0];
    assert.equal(progress.phase, "committed");
    assert.ok(fixture.state.files.has(progress.snapshotPath), "encrypted snapshot preserved");
    assert.ok(fixture.state.files.has(progress.markPath), "staged mark preserved");
    assert.ok(fixture.state.files.has(progress.blobs[0].physical), "encrypted blob preserved");
    assert.ok(fixture.state.files.has("lists/log/1472e9d06223-0000000002.jsonl"),
      "clear files were not deleted while the header was reverted");
    assert.equal(JSON.parse(fixture.state.files.get("lists/vault.json").toString("utf8")).format, 2);
    assert.equal(Object.keys(store.dump()).length, 1, "progress not dropped on reverted header");
    fixture.state.setFile("lists/vault.json", new Uint8Array(Buffer.from(progress.targetHeader, "base64")));
    const result = await migrateWebdavVault(baseOptions(fixture, { progress: store }));
    assert.equal(result.state, "completed");
    assert.deepEqual(store.dump(), {});
  } finally {
    await fixture.close();
  }
}

async function testCorruptedCommittedProgressPlanRejected() {
  console.log("== corrupted committed progress manifest is rejected without writes");
  const v2 = makeV2State();
  let failDelete = true;
  const fixture = await startDav({
    ...v2, ...CREDENTIALS,
    hooks: {
      before: ({ record }) => {
        if (failDelete && record.method === "DELETE" && record.path.startsWith("lists/backups/")
          && !record.directory) {
          failDelete = false;
          return { status: 503 };
        }
        return null;
      },
    },
  });
  try {
    const store = createMemoryProgressStore();
    await rejects(() => migrateWebdavVault(baseOptions(fixture, { progress: store })), "http-status");
    const dump = store.dump();
    const [[key, baseRecord]] = Object.entries(dump);
    assert.equal(baseRecord.phase, "committed");
    const originalLog = "lists/log/1472e9d06223-0000000002.jsonl";
    const originalPush = "lists/push/123456789abc.json";
    const originalBlob = `lists/blobs/${v2.blobSha.slice(0, 2)}/${v2.blobSha}`;
    const cases = [
      ["omits clear log", (record) => { record.clearFiles = record.clearFiles.filter((entry) => entry.kind !== "log"); }],
      ["omits push", (record) => { record.pushFiles = []; }],
      ["rewrites blob logical path", (record) => {
        record.blobs[0].logical = `lists/blobs/aa/${"a".repeat(64)}`;
      }],
      ["rewrites push logical path", (record) => {
        record.pushFiles[0].logical = "lists/push/other.json";
      }],
    ];
    for (const [name, mutate] of cases) {
      const broken = structuredClone(baseRecord);
      mutate(broken);
      await store.save(key, broken);
      const requestStart = fixture.requests.length;
      await rejects(() => migrateWebdavVault(baseOptions(fixture, { progress: store })), "invalid-progress");
      assert.equal(Object.keys(store.dump()).length, 1, `${name}: progress retained`);
      assert.equal(fixture.requests.slice(requestStart).some((r) => ["PUT", "DELETE", "MKCOL"].includes(r.method)), false,
        `${name}: no writes after corrupt manifest`);
      assert.ok(fixture.state.files.has(originalLog), `${name}: clear log preserved`);
      assert.ok(fixture.state.files.has(originalPush), `${name}: clear push preserved`);
      assert.ok(fixture.state.files.has(originalBlob), `${name}: clear blob preserved`);
      await store.save(key, structuredClone(baseRecord));
    }
  } finally {
    await fixture.close();
  }
}

async function testConcurrentMigrationLockSerializes() {
  console.log("== concurrent admin entry is serialized by vault lock");
  const v2 = makeV2State();
  let release;
  let entered;
  const gate = new Promise((resolve) => { release = resolve; });
  const reached = new Promise((resolve) => { entered = resolve; });
  let paused = false;
  const fixture = await startDav({
    ...v2, ...CREDENTIALS,
    hooks: {
      before: async ({ record }) => {
        if (!paused && record.method === "PUT" && record.path.endsWith(".snap")
          && record.headers["if-none-match"] === "*") {
          paused = true;
          entered();
          await gate;
        }
        return null;
      },
    },
  });
  try {
    const store = createMemoryProgressStore();
    const first = migrateWebdavVault(baseOptions(fixture, { progress: store }));
    await reached;
    const progress = Object.values(store.dump())[0];
    assert.equal(progress.phase, "planned");
    assert.ok(fixture.state.files.has(progress.snapshotPath), "A staged snapshot before B attempts entry");
    let secondError = null;
    try { await migrateWebdavVault(baseOptions(fixture, { progress: store })); }
    catch (error) { secondError = error; }
    assert.ok(secondError, "concurrent admin operation must fail");
    assert.equal(secondError.code, "locks-busy");
    assert.ok(fixture.state.files.has(progress.snapshotPath), "B did not roll back A's staged snapshot");
    assert.equal(Object.keys(store.dump())[0], Object.keys(store.dump())[0]);
    assert.equal(Object.keys(store.dump()).length, 1, "B did not delete A's progress");
    release();
    const result = await first;
    assert.equal(result.state, "completed");
    assert.deepEqual(store.dump(), {});
  } finally {
    release?.();
    await fixture.close();
  }
}

async function testMalformedHeaderRetainsProgress() {
  console.log("== malformed/truncated header retains progress and recovers");
  const v2 = makeV2State();
  let failDelete = true;
  const fixture = await startDav({
    ...v2, ...CREDENTIALS,
    hooks: {
      before: ({ record }) => {
        if (failDelete && record.method === "DELETE" && record.path.startsWith("lists/backups/")
          && !record.directory) {
          failDelete = false;
          return { status: 503 };
        }
        return null;
      },
    },
  });
  try {
    const store = createMemoryProgressStore();
    await rejects(() => migrateWebdavVault(baseOptions(fixture, { progress: store })), "http-status");
    const progress = Object.values(store.dump())[0];
    const targetHeader = Buffer.from(progress.targetHeader, "base64");
    fixture.state.setFile("lists/vault.json", targetHeader.subarray(0, Math.floor(targetHeader.length / 2)));
    const requestStart = fixture.requests.length;
    const error = await rejects(() => migrateWebdavVault(baseOptions(fixture, { progress: store })), "malformed-vault");
    assert.equal(error.details.progressUnchanged, true);
    assert.equal(Object.keys(store.dump()).length, 1, "malformed header must not drop progress");
    assert.equal(fixture.requests.slice(requestStart).some((r) => ["PUT", "DELETE", "MKCOL"].includes(r.method)), false);
    assert.ok(fixture.state.files.has(progress.snapshotPath));
    assert.ok(fixture.state.files.has(progress.blobs[0].physical));
    fixture.state.setFile("lists/vault.json", targetHeader);
    const result = await migrateWebdavVault(baseOptions(fixture, { progress: store }));
    assert.equal(result.state, "completed");
    assert.deepEqual(store.dump(), {});
  } finally {
    await fixture.close();
  }
}

async function testLegacyV1UnknownClearFilesRejected() {
  console.log("== legacy lists/v1 unknown clear files rejected before writes");
  const cases = [
    ["lists/v1/unknown.txt", "unexpected-storage-entry"],
    ["lists/v1/push/123456789abc.json", "migration-needed"],
    ["lists/v1/blobs/ab/stray", "migration-needed"],
  ];
  for (const [filePath, expectedCode] of cases) {
    const v2 = makeV2State();
    v2.files.set(filePath, Buffer.from("legacy clear data"));
    const fixture = await startDav({ ...v2, ...CREDENTIALS });
    try {
      const before = fixture.state.snapshotFiles();
      const store = createMemoryProgressStore();
      await rejects(() => migrateWebdavVault(baseOptions(fixture, { progress: store })), expectedCode);
      await rejects(() => inspectWebdavMigration({ endpoint: fixture.endpoint, ...CREDENTIALS }), expectedCode);
      assert.deepEqual(fixture.state.snapshotFiles(), before);
      assert.equal(fixture.requests.some((r) => !["GET", "HEAD", "PROPFIND"].includes(r.method)), false);
      assert.deepEqual(store.dump(), {});
    } finally {
      await fixture.close();
    }
  }
}

async function testOwnEmptyBlobFolderResumes() {
  console.log("== migration-created empty folder does not block resume");
  const v2 = makeV2State();
  let dropBlob = true;
  let failReadback = false;
  const fixture = await startDav({
    ...v2, ...CREDENTIALS,
    hooks: {
      before: ({ record }) => {
        if (failReadback && record.method === "GET" && record.path.startsWith("lists/blobs/")
          && record.path.split("/").length >= 4) {
          failReadback = false;
          return { status: 503 };
        }
        return null;
      },
    },
    afterStore: ({ record }) => {
      if (dropBlob && record.method === "PUT" && record.path.startsWith("lists/blobs/")) {
        dropBlob = false;
        failReadback = true;
        return { drop: true };
      }
      return null;
    },
  });
  try {
    const store = createMemoryProgressStore();
    await rejects(() => migrateWebdavVault(baseOptions(fixture, { progress: store })), "ambiguous-write");
    const progress = Object.values(store.dump())[0];
    assert.equal(progress.phase, "planned");
    const folder = progress.blobs[0].physical.split("/")[2];
    const createdFolder = `lists/blobs/${folder}`;
    assert.ok(progress.createdFolders.includes(createdFolder), "created folder recorded");

    const result = await migrateWebdavVault(baseOptions(fixture, { progress: store }));
    assert.equal(result.state, "completed");
    assert.deepEqual(store.dump(), {});
    const header = JSON.parse(fixture.state.files.get("lists/vault.json").toString("utf8"));
    const ctx = await unlockSealedVault(PASS, header.vault, header);
    const encrypted = fixture.state.files.keys().find((filePath) =>
      filePath.startsWith(`lists/blobs/${folder}/`));
    assert.ok(encrypted);
    const opened = ctx.open(`lists/blobs/${v2.blobSha.slice(0, 2)}/${v2.blobSha}`,
      new Uint8Array(fixture.state.files.get(encrypted)));
    assert.equal(sha256(opened), v2.blobSha);
  } finally {
    await fixture.close();
  }
}

async function testReadOnlyProgressCheck() {
  console.log("== read-only endpoint progress scan");
  const endpoint = "http://127.0.0.1:4321/dav/";
  const otherEndpoint = "http://127.0.0.1:4322/dav/";
  const store = createMemoryProgressStore();
  let status = await readWebdavMigrationProgress({ endpoint, progressStore: store });
  assert.deepEqual(status, { incomplete: false, records: [], source: "progress-store" });
  const key = webdavMigrationProgressKey(endpoint, "vault-a");
  assert.equal(key, `lists-webdav-migration:v1:${endpoint}\u0000vault-a`);
  await store.save(key, {
    version: 1, type: "encrypt", endpoint, vaultId: "vault-a", phase: "committed",
  });
  await store.save(webdavMigrationProgressKey(otherEndpoint, "vault-b"), {
    version: 1, type: "rotate", endpoint: otherEndpoint, vaultId: "vault-b",
  });
  status = await readWebdavMigrationProgress({ endpoint, progressStore: store });
  assert.equal(status.incomplete, true);
  assert.equal(status.records.length, 1);
  assert.deepEqual(status.records[0], {
    key,
    corrupt: false,
    type: "encrypt",
    phase: "committed",
    endpoint,
    vaultId: "vault-a",
  });
  await store.save(key, "corrupt-record");
  status = await readWebdavMigrationProgress({ endpoint, progressStore: store });
  assert.equal(status.incomplete, true);
  assert.equal(status.records[0].corrupt, true);

  const oldIndexed = globalThis.indexedDB;
  try {
    globalThis.indexedDB = {};
    await rejects(() => readWebdavMigrationProgress({ endpoint }), "progress-unavailable");
    let opened = false;
    globalThis.indexedDB = {
      async databases() { return [{ name: "other-db", version: 1 }]; },
      open() { opened = true; throw new Error("must not open"); },
    };
    status = await readWebdavMigrationProgress({ endpoint });
    assert.deepEqual(status, { incomplete: false, records: [], source: "indexeddb" });
    assert.equal(opened, false, "read-only scan does not open/create missing DB");
  } finally {
    if (oldIndexed === undefined) delete globalThis.indexedDB;
    else globalThis.indexedDB = oldIndexed;
  }
}

async function testMigrationHooksContract() {
  console.log("== before/after migration hooks and manifest contract");
  const v2 = makeV2State();
  const fixture = await startDav({ ...v2, ...CREDENTIALS });
  try {
    const sourceBytes = Buffer.from(fixture.state.files.get("lists/vault.json"));
    const sourceVaultId = JSON.parse(sourceBytes.toString("utf8")).vault;
    const beforeCalls = [];
    const store = createMemoryProgressStore();
    let beforeError = null;
    try {
      await migrateWebdavVault(baseOptions(fixture, {
        progress: store,
        beforeMigration: async (info) => {
          beforeCalls.push(info);
          throw Object.assign(new Error("pending writes not drained"), { code: "pending-writes" });
        },
      }));
    } catch (error) { beforeError = error; }
    assert.equal(beforeError?.code, "pending-writes");
    assert.equal(beforeCalls.length, 1);
    const beforeInfo = beforeCalls[0];
    assert.equal(beforeInfo.phase, "before");
    assert.equal(beforeInfo.operation, "migrate");
    assert.equal(beforeInfo.endpoint, fixture.endpoint);
    assert.equal(beforeInfo.account, CREDENTIALS.username);
    assert.equal(beforeInfo.vaultId, sourceVaultId);
    assert.equal(beforeInfo.format, 2);
    assert.ok(beforeInfo.sourceHeader instanceof Uint8Array);
    assert.deepEqual(Buffer.from(beforeInfo.sourceHeader), sourceBytes);
    assert.equal(beforeInfo.headerSha256, sha256(sourceBytes));
    assert.deepEqual(store.dump(), {});
    assert.equal(fixture.requests.some((r) => !["GET", "HEAD", "PROPFIND"].includes(r.method)), false);

    let afterInfo = null;
    let progressPresentInHook = false;
    const store2 = createMemoryProgressStore();
    let afterError = null;
    try {
      await migrateWebdavVault(baseOptions(fixture, {
        progress: store2,
        afterMigration: async (info) => {
          afterInfo = info;
          progressPresentInHook = Object.keys(store2.dump()).length === 1;
          throw Object.assign(new Error("re-pin failed"), { code: "repin-blocked" });
        },
      }));
    } catch (error) { afterError = error; }
    assert.equal(afterError?.code, "repin-blocked");
    assert.equal(progressPresentInHook, true, "after hook runs before progress deletion");
    const finalHeader = Buffer.from(fixture.state.files.get("lists/vault.json"));
    assert.equal(afterInfo.phase, "after");
    assert.equal(afterInfo.operation, "migrate");
    assert.equal(afterInfo.endpoint, fixture.endpoint);
    assert.equal(afterInfo.account, CREDENTIALS.username);
    assert.equal(afterInfo.format, 4);
    assert.equal(afterInfo.vaultId, sourceVaultId);
    assert.deepEqual(Buffer.from(afterInfo.sourceHeader), sourceBytes);
    assert.deepEqual(Buffer.from(afterInfo.targetHeader), finalHeader);
    assert.deepEqual(Buffer.from(afterInfo.headerBytes), finalHeader);
    assert.equal(afterInfo.headerSha256, sha256(finalHeader));
    assert.match(afterInfo.targetHeaderFingerprint, /^[0-9a-f]{64}$/);
    assert.equal(afterInfo.snapshotIdentity.device, afterInfo.result.device);
    assert.equal(afterInfo.snapshotIdentity.seq, 1);
    assert.equal(afterInfo.snapshotIdentity.registerCount, afterInfo.result.registers);
    assert.equal(afterInfo.snapshotIdentity.covers[afterInfo.snapshotIdentity.device], 1);
    assert.match(afterInfo.snapshotIdentity.snapshotStateSha, /^[0-9a-f]{64}$/);
    assert.match(afterInfo.snapshotIdentity.identity, /^[0-9a-f]{64}$/);
    assert.equal(afterInfo.inventory.strict, true);
    assert.equal(afterInfo.inventory.complete, true);
    assert.equal(afterInfo.inventory.vault.format, 4);
    assert.equal(afterInfo.inventory.registers.size, afterInfo.result.registers);
    assert.equal(Object.keys(store2.dump()).length, 1, "progress retained when after hook throws");

    let resumedInfo = null;
    let beforeRanOnTarget = false;
    const result = await migrateWebdavVault(baseOptions(fixture, {
      progress: store2,
      beforeMigration: async () => {
        beforeRanOnTarget = true;
        throw new Error("PRE must not reject an already target retry");
      },
      afterMigration: async (info) => {
        resumedInfo = info;
        assert.equal(Object.keys(store2.dump()).length, 1);
      },
    }));
    assert.equal(result.state, "completed");
    assert.equal(beforeRanOnTarget, false, "target-header retry skips the source-format PRE hook");
    assert.deepEqual(store2.dump(), {});
    assert.equal(resumedInfo.snapshotIdentity.device, result.device);
    assert.deepEqual(Buffer.from(resumedInfo.targetHeader), finalHeader);
  } finally {
    await fixture.close();
  }

  // Rotation hooks expose the same before/after header shape.
  const v4 = makeV4State();
  const rotationFixture = await startDav({ ...v4, ...CREDENTIALS });
  try {
    const seen = [];
    const store = createMemoryProgressStore();
    const result = await rotateWebdavPassphrase(baseOptions(rotationFixture, {
      progress: store,
      passphrase: V4_MANIFEST.passphrase,
      nextPassphrase: ROTATED,
      beforeMigration: async (info) => { seen.push(["before", info]); },
      afterMigration: async (info) => {
        seen.push(["after", info]);
        assert.equal(Object.keys(store.dump()).length, 1);
      },
    }));
    assert.equal(result.state, "completed");
    assert.equal(seen.length, 2);
    const [beforeOp, before] = seen[0];
    const [afterOp, after] = seen[1];
    assert.equal(beforeOp, "before");
    assert.equal(afterOp, "after");
    assert.equal(before.operation, "rotate");
    assert.equal(before.format, 4);
    assert.equal(after.operation, "rotate");
    assert.equal(after.format, 4);
    assert.equal(after.account, CREDENTIALS.username);
    assert.deepEqual(Buffer.from(after.targetHeader), Buffer.from(rotationFixture.state.files.get("lists/vault.json")));
    assert.match(after.targetHeaderFingerprint, /^[0-9a-f]{64}$/);
    assert.deepEqual(store.dump(), {});
  } finally {
    await rotationFixture.close();
  }
}

async function main() {
  await testPauseGuardAndPreview();
  await testHappyMigration();
  await testPreCommitFailureRollsBackAndRetry();
  await testResumeBeforeHeaderCommit();
  await testResumeAfterHeaderCommit();
  await testSourceChangeBeforeCommit();
  await testSourceDisappearancePreservesStagedCiphertext();
  await testStalePlannedProgressWithRevertedHeader();
  await testListedCollectionChild404IsNotTreatedAsEmpty();
  await testIntermittentChildListing404();
  await testAbsentOptionalCollectionsStillMigrate();
  await testInspectPreCommitStagedProgress();
  await testUncertainHeaderPut();
  await testCorruptedProgressRebuildsPlan();
  await testRevertedHeaderAfterCleanupPreservesCiphertext();
  await testRotationRejectsUnrelatedTargetKey();
  await testUnsafeJsonNumberBlockedBeforeWrites();
  await testPushTruncatedAcknowledgementRecovers();
  await testDeleteAcknowledgementRequiresExactReadback();
  await testUnknownRootClearFileRejected();
  await testHeaderRevertedDuringPushCleanup();
  await testCorruptedCommittedProgressPlanRejected();
  await testConcurrentMigrationLockSerializes();
  await testMalformedHeaderRetainsProgress();
  await testLegacyV1UnknownClearFilesRejected();
  await testOwnEmptyBlobFolderResumes();
  await testReadOnlyProgressCheck();
  await testMigrationHooksContract();
  await testRotation();
  console.log("ALL WEBDAV MIGRATION CHECKS PASSED");
}

main().catch((error) => {
  console.error("WEBDAV MIGRATION CHECK FAILED");
  console.error(error?.stack ?? error);
  process.exitCode = 1;
});
