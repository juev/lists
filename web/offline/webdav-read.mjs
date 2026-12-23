// Bounded read-only WebDAV preview of an unencrypted Lists format-2 vault.
// No writes, no redirects, no backend/proxy, no encrypted-storage support.
const DAV = "DAV:";
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_DECOMPRESSED_BYTES = 8 * 1024 * 1024;
const MAX_LIST_BYTES = 1024 * 1024;
const MAX_TOTAL_BYTES = 16 * 1024 * 1024;
const MAX_FILES = 512;
const TIMEOUT_MS = 15000;
const HLC = /^[0-9a-f]{12}-[0-9a-f]{4}-[0-9a-f]{12}$/;
class WebdavReadError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "WebdavReadError";
    this.code = code;
    this.status = details.status ?? null;
  }
}
const fail = (code, message, details) => new WebdavReadError(code, message, details);
function validateEndpoint(input) {
  if (typeof input !== "string" || !input.trim()) throw fail("invalid-endpoint", "WebDAV endpoint must be a URL");
  let url;
  try { url = new URL(input.trim()); } catch { throw fail("invalid-endpoint", "WebDAV endpoint is not a valid URL"); }
  if (url.username || url.password) throw fail("invalid-endpoint", "Endpoint must not embed credentials");
  if (url.search || url.hash) throw fail("invalid-endpoint", "Endpoint must not contain a query or fragment");
  const loopback = ["localhost", "[::1]", "::1"].includes(url.hostname.toLowerCase())
    || /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.test(url.hostname)
      && url.hostname.split(".").slice(1).every((part) => Number(part) <= 255);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) throw fail("invalid-endpoint", "Use HTTPS or loopback HTTP only");
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  return url;
}
function authHeader(username, password) {
  const hasUser = username !== undefined && username !== null;
  const hasPass = password !== undefined && password !== null;
  if (!hasUser && !hasPass) return null;
  if (!hasUser || !hasPass || typeof username !== "string" || typeof password !== "string"
    || !username || /[\r\n:]/.test(username) || /[\r\n]/.test(password)) throw fail("invalid-credentials", "Invalid Basic auth credentials");
  const bytes = new TextEncoder().encode(`${username}:${password}`);
  return `Basic ${btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(""))}`;
}
const cancel = async (response) => { try { await response.body?.cancel(); } catch { /* closed */ } };
async function readBounded(response, limit, budget) {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) {
    await cancel(response);
    throw fail("response-too-large", `WebDAV response exceeds ${limit} bytes`);
  }
  if (!response.body) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    budget.total += bytes.byteLength;
    if (bytes.byteLength > limit || budget.total > MAX_TOTAL_BYTES) throw fail("response-too-large", "Response too large");
    return bytes;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      budget.total += value.byteLength;
      if (size > limit || budget.total > MAX_TOTAL_BYTES) {
        try { await reader.cancel(); } catch { /* closed */ }
        throw fail("response-too-large", "WebDAV response exceeds bound");
      }
      chunks.push(value);
    }
  } finally {
    try { reader.releaseLock(); } catch { /* released */ }
  }
  const out = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.byteLength; }
  return out;
}
async function send(url, method, headers, body, auth, budget, limit) {
  const requestHeaders = { Accept: "application/xml, text/xml", ...headers };
  if (auth) requestHeaders.Authorization = auth;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  let response;
  try {
    response = await fetch(url, { method, headers: requestHeaders, body, redirect: "error", credentials: "omit", cache: "no-store", signal: controller.signal });
  } catch (error) {
    clearTimeout(timer);
    throw fail("network-or-cors", "Network, CORS, timeout or blocked redirect", { causeName: error?.name });
  }
  try {
    if (response.status === 401 || response.status === 403) {
      const status = response.status;
      await cancel(response);
      throw fail(status === 401 ? "unauthorized" : "forbidden", `WebDAV server answered ${status}`, { status });
    }
    if (response.status === 404) { await cancel(response); return { status: 404, bytes: null }; }
    if ((method === "PROPFIND" && response.status !== 207) || (method === "GET" && response.status !== 200)) {
      const status = response.status;
      await cancel(response);
      throw fail("http-status", `Unexpected HTTP ${status}`, { status });
    }
    return { status: response.status, bytes: await readBounded(response, limit, budget) };
  } finally { clearTimeout(timer); }
}
function decodeUtf8(bytes, code, message) {
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { throw fail(code, message); }
}
function parseJsonStrict(text, code) {
  // JSON.parse validates syntax but discards duplicate keys, so scan string tokens before parsing.
  const stack = [];
  try {
    for (const match of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}\[\]]/gs)) {
      const token = match[0];
      if (token === "{" || token === "[") {
        if (stack.length === 64) throw fail(code, "JSON nesting is too deep");
        stack.push(token === "{" ? new Set() : null);
      } else if (token === "}" || token === "]") {
        stack.pop();
      } else if (stack.at(-1)) {
        let end = match.index + token.length;
        while (end < text.length && " \t\r\n".includes(text[end])) end++;
        if (text[end] !== ":") continue;
        const key = JSON.parse(token);
        if (stack.at(-1).has(key)) throw fail(code, "Duplicate JSON key");
        stack.at(-1).add(key);
      }
    }
    return JSON.parse(text);
  } catch (error) {
    if (error instanceof WebdavReadError) throw error;
    throw fail(code, "Invalid JSON");
  }
}
function hrefUrl(base, raw) {
  if (typeof raw !== "string" || !raw.trim() || /[\u0000-\u001f\u007f]/.test(raw)) throw fail("invalid-listing", "Listing entry is missing a safe href");
  let url;
  try { url = new URL(raw.trim(), base); } catch { throw fail("invalid-listing", "Listing href is not a URL"); }
  if (!["http:", "https:"].includes(url.protocol) || url.origin !== base.origin
    || url.username || url.password || url.search || url.hash) throw fail("invalid-listing", "Listing href escapes the endpoint origin or path");
  return url;
}
function parseHttpStatus(el) {
  const match = /^HTTP\/\d(?:\.\d)?\s+(\d{3})\b/i.exec(el?.textContent?.trim() ?? "");
  return match ? Number(match[1]) : null;
}
function statusFailure(status, message) {
  if (status === 401) return fail("unauthorized", message, { status });
  if (status === 403) return fail("forbidden", message, { status });
  return fail("invalid-listing", `${message} (HTTP ${status})`, { status });
}
function parseListing(bytes, collectionUrl) {
  const xml = decodeUtf8(bytes, "invalid-listing", "PROPFIND response is not valid UTF-8");
  const doc = new DOMParser().parseFromString(xml, "application/xml");
  if (doc.getElementsByTagNameNS("*", "parsererror").length || !doc.documentElement
    || doc.documentElement.namespaceURI !== DAV || doc.documentElement.localName !== "multistatus") throw fail("invalid-listing", "Expected a well-formed DAV:multistatus document");
  const responses = [...doc.documentElement.children].filter((el) => el.namespaceURI === DAV && el.localName === "response");
  if (responses.length > MAX_FILES) throw fail("too-many-files", `Listing exceeds ${MAX_FILES} entries`);
  const prefix = collectionUrl.pathname;
  const names = [];
  let collectionSeen = false;
  for (const response of responses) {
    const hrefEl = [...response.children].find((el) => el.namespaceURI === DAV && el.localName === "href");
    const url = hrefUrl(collectionUrl, hrefEl?.textContent);
    if (url.pathname === prefix || url.pathname === prefix.slice(0, -1)) {
      if (collectionSeen) throw fail("invalid-listing", "Duplicate collection response");
      collectionSeen = true;
      const responseStatusEl = [...response.children].find((el) => el.namespaceURI === DAV && el.localName === "status");
      const responseStatus = parseHttpStatus(responseStatusEl);
      if (responseStatus !== null && (responseStatus < 200 || responseStatus >= 300)) throw statusFailure(responseStatus, "Collection PROPFIND listing failed");
      let compatible = false;
      const propstatStatuses = [];
      for (const propstat of response.children) {
        if (propstat.namespaceURI !== DAV || propstat.localName !== "propstat") continue;
        const statusEl = [...propstat.children].find((el) => el.namespaceURI === DAV && el.localName === "status");
        const status = parseHttpStatus(statusEl);
        if (status !== null) propstatStatuses.push(status);
        if (status === null || status < 200 || status >= 300) continue;
        const prop = [...propstat.children].find((el) => el.namespaceURI === DAV && el.localName === "prop");
        const resourcetype = [...(prop?.children ?? [])].find((el) => el.namespaceURI === DAV && el.localName === "resourcetype");
        if ([...(resourcetype?.children ?? [])].some((el) => el.namespaceURI === DAV && el.localName === "collection")) compatible = true;
      }
      if (!compatible) {
        const denied = propstatStatuses.find((status) => status === 401 || status === 403);
        if (denied) throw statusFailure(denied, "Collection PROPFIND listing failed");
        throw fail("invalid-listing", "Collection response is not a successful DAV:collection");
      }
      continue;
    }
    if (!url.pathname.startsWith(prefix)) throw fail("invalid-listing", "Listing entry is outside the collection");
    const relative = url.pathname.slice(prefix.length);
    if (!relative || relative.includes("/")) throw fail("invalid-listing", "Listing entry is not a direct child");
    let name;
    try { name = decodeURIComponent(relative); } catch { throw fail("invalid-listing", "Listing name is not valid percent-encoding"); }
    if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\\")
      || /[\u0000-\u001f\u007f]/.test(name)) throw fail("invalid-listing", "Listing entry has an unsafe name");
    names.push(name);
  }
  if (!collectionSeen) throw fail("invalid-listing", "Listing has no collection response");
  return names;
}
async function propfind(url, auth, budget) {
  const body = '<?xml version="1.0"?><D:propfind xmlns:D="DAV:"><D:prop><D:resourcetype/></D:prop></D:propfind>';
  const res = await send(url, "PROPFIND", { "Content-Type": "application/xml; charset=utf-8", Depth: "1" }, body, auth, budget, MAX_LIST_BYTES);
  return res.status === 404 ? [] : parseListing(res.bytes, url);
}
async function getFile(url, auth, budget, optional = false) {
  const res = await send(url, "GET", {}, null, auth, budget, MAX_FILE_BYTES);
  if (res.status === 404) {
    if (optional) return null;
    throw fail("gap", "A listed vault file disappeared during the preview");
  }
  return res.bytes;
}
async function readVault(base, path, auth, budget) {
  const bytes = await getFile(new URL(path, base), auth, budget, true);
  if (!bytes) return null;
  const text = decodeUtf8(bytes, "malformed-vault", "vault.json is not valid UTF-8");
  const vault = parseJsonStrict(text, "malformed-vault");
  if (!vault || typeof vault !== "object" || Array.isArray(vault) || !Number.isInteger(vault.format)
    || typeof vault.vault !== "string" || !vault.vault || vault.vault.length > 128 || /[\u0000-\u001f\u007f]/.test(vault.vault)) {
    throw fail("malformed-vault", "vault.json has no valid format and identifier");
  }
  return vault;
}
function parseName(name, suffix) {
  if (!name.endsWith(suffix)) return null;
  const stem = name.slice(0, -suffix.length);
  const dash = stem.indexOf("-");
  if (dash <= 0) return null;
  const device = stem.slice(0, dash);
  const seqText = stem.slice(dash + 1);
  if (!/^\d{10}$/.test(seqText)) return null;
  const seq = Number(seqText);
  return Number.isSafeInteger(seq) && seq >= 1 ? { device, seq } : null;
}
function addNames(index, names, root, dir) {
  for (const name of names) {
    const parsed = parseName(name, ".jsonl");
    if (!parsed) continue;
    let bySeq = index.get(parsed.device);
    if (!bySeq) { bySeq = new Map(); index.set(parsed.device, bySeq); }
    if (!bySeq.has(parsed.seq)) bySeq.set(parsed.seq, { root, dir, name, ...parsed });
  }
}
function addMarks(index, names) {
  for (const name of names) {
    const parsed = parseName(name, ".snap");
    if (!parsed) continue;
    let set = index.get(parsed.device);
    if (!set) { set = new Set(); index.set(parsed.device, set); }
    set.add(parsed.seq);
  }
}
async function gunzip(bytes, budget) {
  const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip")).getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_DECOMPRESSED_BYTES) {
        try { await reader.cancel(); } catch { /* closed */ }
        throw fail("corrupt-batch", "Snapshot exceeds the decompressed size bound");
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof WebdavReadError) throw error;
    throw fail("corrupt-batch", "Snapshot is not a complete valid gzip stream");
  } finally {
    try { reader.releaseLock(); } catch { /* released */ }
  }
  if (budget.total + size > MAX_TOTAL_BYTES) throw fail("response-too-large", "Decompressed data exceeds bound");
  budget.total += size;
  const out = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.byteLength; }
  return out;
}
const utf8Bytes = (text) => new TextEncoder().encode(text).byteLength;
const keyOk = (key) => typeof key === "string" && key.length > 0 && utf8Bytes(key) <= 200;
function parseChange(line) {
  const raw = parseJsonStrict(line, "corrupt-batch");
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw fail("corrupt-batch", "Change is not an object");
  const keys = Object.keys(raw);
  if (keys.length !== 5 || !["k", "i", "f", "v", "t"].every((key) => key in raw)) throw fail("corrupt-batch", "Change does not have exactly k, i, f, v, t");
  if (!keyOk(raw.k) || !keyOk(raw.i) || !keyOk(raw.f)) throw fail("corrupt-batch", "Change key is empty or over 200 bytes");
  if (typeof raw.t !== "string" || !HLC.test(raw.t)) throw fail("corrupt-batch", "Change has a non-canonical HLC stamp");
  return { kind: raw.k, id: raw.i, field: raw.f, value: raw.v, stamp: raw.t };
}
async function decodeBatch(bytes, meta, budget) {
  let data = bytes;
  let compressed = false;
  if (meta.kind === "snapshot") {
    compressed = bytes[0] === 0x1f && bytes[1] === 0x8b;
    if (compressed) data = await gunzip(bytes, budget);
  } else if (bytes[0] === 0x1f && bytes[1] === 0x8b) throw fail("corrupt-batch", "Log batch must not be gzip-compressed");
  const text = decodeUtf8(data, "corrupt-batch", "Batch is not valid UTF-8");
  if (!text.endsWith("\n") || text.includes("\r")) throw fail("corrupt-batch", "Batch must use strict LF lines");
  const lines = text.split("\n");
  lines.pop();
  if (!lines.length) throw fail("corrupt-batch", "Batch has no header");
  const header = parseJsonStrict(lines[0], "corrupt-batch");
  if (!header || typeof header !== "object" || Array.isArray(header)) throw fail("corrupt-batch", "Batch header is not an object");
  const allowed = new Set(["v", "device", "seq", "count", "covers"]);
  for (const key of Object.keys(header)) if (!allowed.has(key)) throw fail("corrupt-batch", "Batch header has an unknown field");
  // Rust decode accepts batch header v in 1..FORMAT (2); the vault itself is format 2.
  if (!Number.isInteger(header.v) || header.v < 1) throw fail("corrupt-batch", "Batch version is invalid");
  if (header.v > 2) throw fail("unsupported-batch", `Batch version ${header.v} is not supported`);
  if (meta.kind === "snapshot" && !compressed && header.v !== 1) throw fail("corrupt-batch", "Format-2 snapshot must be gzip-compressed; only a plain format-1 snapshot is compatible");
  if (typeof header.device !== "string" || !header.device || header.device !== meta.device) throw fail("corrupt-batch", "Batch device does not match its file name");
  if (!Number.isSafeInteger(header.seq) || header.seq !== meta.seq) throw fail("corrupt-batch", "Batch seq does not match its file name");
  if (!Number.isSafeInteger(header.count) || header.count < 0) throw fail("corrupt-batch", "Batch count is invalid");
  if ("covers" in header) {
    if (!header.covers || typeof header.covers !== "object" || Array.isArray(header.covers)) throw fail("corrupt-batch", "Batch covers is not a table");
    for (const [device, seq] of Object.entries(header.covers)) {
      if (!device || !Number.isSafeInteger(seq) || seq < 0) throw fail("corrupt-batch", "Batch covers entry is invalid");
    }
  } else if (meta.kind === "snapshot") header.covers = {};
  if (meta.kind === "log" && header.covers && Object.keys(header.covers).length) throw fail("corrupt-batch", "A log batch must not carry snapshot covers");
  if (lines.length !== header.count + 1) throw fail("corrupt-batch", "Batch change count does not match its header");
  return { header, changes: lines.slice(1).map(parseChange) };
}
export async function readWebdavVault({ endpoint, username, password } = {}) {
  const base = validateEndpoint(endpoint);
  const auth = authHeader(username, password);
  const budget = { total: 0 };
  const vault = await readVault(base, "lists/vault.json", auth, budget);
  if (!vault) throw fail("vault-not-found", "No lists/vault.json was found at the endpoint");
  if (vault.format === 4) throw fail("encrypted-vault", "Encrypted vaults are not supported; stopped after vault.json");
  if (vault.format !== 2) throw fail("unsupported-vault", `Vault format ${vault.format} is not supported; only format 2 is supported`);
  const roots = ["lists", "lists/v1"];
  const listings = new Map();
  let listed = 0;
  for (const dir of roots) {
    for (const kind of ["log", "snap"]) {
      const collection = new URL(`${dir}/${kind}/`, base);
      const names = await propfind(collection, auth, budget);
      listed += names.length;
      if (listed > MAX_FILES * 4) throw fail("too-many-files", "Vault directories list too many entries");
      listings.set(`${dir}/${kind}`, names);
    }
  }
  const legacyEntries = [...(listings.get("lists/v1/log") ?? []), ...(listings.get("lists/v1/snap") ?? [])];
  if (legacyEntries.some((name) => parseName(name, ".jsonl") || parseName(name, ".snap"))) {
    throw fail("migration-needed", "Legacy lists/v1 journal files are present; migrate the storage before previewing");
  }
  const logs = new Map(), snaps = new Map(), marks = new Map();
  addNames(logs, listings.get("lists/log"), "lists", "lists/log");
  addMarks(marks, listings.get("lists/log"));
  addNames(snaps, listings.get("lists/snap"), "lists", "lists/snap");
  const registers = new Map(), cursors = new Map(), applied = [];
  const merge = (batch) => {
    for (const change of batch.changes) {
      const key = `${change.kind}\u0000${change.id}\u0000${change.field}`;
      const previous = registers.get(key);
      if (!previous || change.stamp > previous.stamp) {
        registers.set(key, { kind: change.kind, id: change.id, field: change.field, value: change.value, stamp: change.stamp });
      }
    }
  };
  const devices = [...new Set([...logs.keys(), ...snaps.keys(), ...marks.keys()])].sort();
  // One latest snapshot per device first, then contiguous tails from the resulting cursors.
  for (const device of devices) {
    const bySeq = snaps.get(device);
    if (!bySeq?.size) continue;
    const seq = Math.max(...bySeq.keys());
    const entry = bySeq.get(seq);
    const bytes = await getFile(new URL(`${entry.dir}/${encodeURIComponent(entry.name)}`, base), auth, budget);
    const batch = await decodeBatch(bytes, { kind: "snapshot", device, seq }, budget);
    merge(batch);
    applied.push({ kind: "snapshot", device, seq, changes: batch.changes.length, root: entry.root });
    for (const [covered, coveredSeq] of Object.entries(batch.header.covers ?? {})) {
      if (covered === device) continue; // Rust inserts this device's snapshot seq after merging covers.
      cursors.set(covered, Math.max(cursors.get(covered) ?? 0, coveredSeq));
    }
    cursors.set(device, Math.max(cursors.get(device) ?? 0, seq));
  }
  for (const device of devices) {
    let cursor = cursors.get(device) ?? 0;
    const bySeq = logs.get(device);
    if (bySeq) {
      const higher = [...bySeq.keys()].filter((seq) => seq > cursor).sort((a, b) => a - b);
      if (higher.length && higher[0] !== cursor + 1) throw fail("gap", `Missing log file ${device}-${String(cursor + 1).padStart(10, "0")} before ${higher[0]}`);
      for (;;) {
        const next = cursor + 1;
        if (!bySeq.has(next)) break;
        const entry = bySeq.get(next);
        const bytes = await getFile(new URL(`${entry.dir}/${encodeURIComponent(entry.name)}`, base), auth, budget);
        const batch = await decodeBatch(bytes, { kind: "log", device, seq: next }, budget);
        merge(batch);
        applied.push({ kind: "log", device, seq: next, changes: batch.changes.length, root: entry.root });
        cursor = next;
        cursors.set(device, cursor);
      }
      if ([...bySeq.keys()].some((seq) => seq > cursor)) throw fail("gap", `Log files are not contiguous for ${device}`);
    }
    for (const markSeq of marks.get(device) ?? []) {
      if (markSeq > cursor) throw fail("gap", `Snapshot mark ${markSeq} is ahead of cursor ${cursor} for ${device}`);
    }
  }
  return {
    endpoint: base.href, vault: { format: vault.format, id: vault.vault, root: "lists" },
    applied, cursors: Object.fromEntries([...cursors].sort(([a], [b]) => a.localeCompare(b))), registers,
  };
}
