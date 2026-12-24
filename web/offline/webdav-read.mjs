// Bounded read-only WebDAV preview of an existing Lists format-2 plaintext or
// format-4 encrypted vault. No writes, no redirects, no backend/proxy.
// The passphrase is used only for the ephemeral unlock handle and never kept.
const DAV = "DAV:";
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_DECOMPRESSED_BYTES = 8 * 1024 * 1024;
const MAX_LIST_BYTES = 1024 * 1024;
const MAX_TOTAL_BYTES = 16 * 1024 * 1024;
const MAX_FILES = 512;
const MAX_APPEND_BATCH_BYTES = 1024 * 1024;
const APPEND_LISTING_MARGIN_BYTES = 16 * 1024;
const SEALED_OVERHEAD = 23; // LSE1 + 19-byte prefix
const SEALED_CHUNK = 64 * 1024;
const SEALED_TAG = 16;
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
const sealedWireLength = (plain) => plain === 0 ? SEALED_OVERHEAD + SEALED_TAG
  : SEALED_OVERHEAD + plain + Math.ceil(plain / SEALED_CHUNK) * SEALED_TAG;
const validPassphrase = (value) => typeof value === "string" && value.length > 0 && !/[\uD800-\uDFFF]/u.test(value);
const validSealedField = (value) => typeof value === "string" && value.length > 0;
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
const cancelled = () => fail("aborted", "WebDAV inventory was cancelled");
async function readBounded(response, limit, budget, signal) {
  if (signal?.aborted) { await cancel(response); throw cancelled(); }
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) {
    await cancel(response);
    throw fail("response-too-large", `WebDAV response exceeds ${limit} bytes`);
  }
  if (!response.body) {
    let bytes;
    try { bytes = new Uint8Array(await response.arrayBuffer()); }
    catch (error) {
      if (signal?.aborted) throw fail("aborted", "WebDAV inventory was cancelled", { causeName: error?.name });
      throw error;
    }
    budget.total += bytes.byteLength;
    if (bytes.byteLength > limit || budget.total > MAX_TOTAL_BYTES) throw fail("response-too-large", "Response too large");
    return bytes;
  }
  const reader = response.body.getReader();
  const abortReader = () => { reader.cancel().catch(() => {}); };
  signal?.addEventListener("abort", abortReader, { once: true });
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      if (signal?.aborted) { try { await reader.cancel(); } catch { /* closed */ } throw cancelled(); }
      const { done, value } = await reader.read();
      if (signal?.aborted) { try { await reader.cancel(); } catch { /* closed */ } throw cancelled(); }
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
    signal?.removeEventListener("abort", abortReader);
    try { reader.releaseLock(); } catch { /* released */ }
  }
  const out = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.byteLength; }
  return out;
}
async function send(url, method, headers, body, auth, budget, limit, signal) {
  if (signal?.aborted) throw cancelled();
  const requestHeaders = { Accept: "application/xml, text/xml", ...headers };
  if (auth) requestHeaders.Authorization = auth;
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    let response;
    try {
      response = await fetch(url, { method, headers: requestHeaders, body, redirect: "error", credentials: "omit", cache: "no-store", signal: controller.signal });
    } catch (error) {
      if (signal?.aborted) throw fail("aborted", "WebDAV inventory was cancelled", { causeName: error?.name });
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
      return { status: response.status, bytes: await readBounded(response, limit, budget, signal) };
    } catch (error) {
      if (error instanceof WebdavReadError) throw error;
      if (signal?.aborted) throw fail("aborted", "WebDAV inventory was cancelled", { causeName: error?.name });
      throw fail("network-or-cors", "WebDAV response body failed", { causeName: error?.name });
    }
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}
function decodeUtf8(bytes, code, message) {
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { throw fail(code, message); }
}
function parseJsonStrict(text, code) {
  // JSON.parse silently drops duplicate keys and rounds integers outside its safe range.
  const stack = [];
  try {
    for (const match of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}\[\]]|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/gs)) {
      const token = match[0];
      if (token === "{" || token === "[") {
        if (stack.length === 64) throw fail(code, "JSON nesting is too deep");
        stack.push(token === "{" ? new Set() : null);
      } else if (token === "}" || token === "]") {
        stack.pop();
      } else if (token[0] === '"') {
        // JSON.parse accepts escaped lone surrogates; Rust's serde_json rejects them.
        const decoded = token.includes("\\u") ? JSON.parse(token) : null;
        if (decoded !== null && /[\uD800-\uDFFF]/u.test(decoded)) throw fail(code, "JSON string is not valid Unicode");
        if (!stack.at(-1)) continue;
        let end = match.index + token.length;
        while (end < text.length && " \t\r\n".includes(text[end])) end++;
        if (text[end] !== ":") continue;
        const key = decoded ?? JSON.parse(token);
        if (stack.at(-1).has(key)) throw fail(code, "Duplicate JSON key");
        stack.at(-1).add(key);
      } else {
        const value = Number(token);
        if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value))) {
          throw fail(code, "JSON number is outside the browser's lossless range");
        }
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
function parseListingStrict(bytes, collectionUrl) {
  const xml = decodeUtf8(bytes, "invalid-listing", "PROPFIND response is not valid UTF-8");
  const doc = new DOMParser().parseFromString(xml, "application/xml");
  if (doc.getElementsByTagNameNS("*", "parsererror").length || !doc.documentElement
    || doc.documentElement.namespaceURI !== DAV || doc.documentElement.localName !== "multistatus") {
    throw fail("invalid-listing", "Expected a well-formed DAV:multistatus document");
  }
  const responses = [...doc.documentElement.children];
  for (const child of responses) {
    if (child.namespaceURI !== DAV || child.localName !== "response") {
      throw fail("invalid-listing", "Multistatus contains an unexpected element");
    }
  }
  if (responses.length > MAX_FILES) throw fail("too-many-files", `Listing exceeds ${MAX_FILES} entries`);
  const prefix = collectionUrl.pathname;
  const names = [];
  const seenNames = new Set();
  let collectionSeen = false;
  for (const response of responses) {
    const children = [...response.children];
    for (const child of children) {
      if (child.namespaceURI !== DAV || !["href", "status", "propstat"].includes(child.localName)) {
        throw fail("invalid-listing", "DAV response contains an unexpected element");
      }
    }
    const hrefs = children.filter((el) => el.namespaceURI === DAV && el.localName === "href");
    if (hrefs.length !== 1) throw fail("invalid-listing", "DAV response must contain exactly one href");
    const hrefEl = hrefs[0];
    if (hrefEl.children.length) throw fail("invalid-listing", "DAV href must contain text only");
    const urls = strictHref(collectionUrl, hrefEl.textContent);

    const statuses = children.filter((el) => el.namespaceURI === DAV && el.localName === "status");
    if (statuses.length > 1) throw fail("invalid-listing", "DAV response repeats its status element");
    for (const statusEl of statuses) {
      if (statusEl.children.length) throw fail("invalid-listing", "DAV status must contain text only");
      const code = parseHttpStatus(statusEl);
      if (code === null) throw fail("invalid-listing", "DAV response has a malformed status");
      if (code < 200 || code >= 300) throw statusFailure(code, "DAV response status is not successful");
    }

    const propstats = children.filter((el) => el.namespaceURI === DAV && el.localName === "propstat");
    if (!propstats.length) throw fail("invalid-listing", "DAV response is missing its propstat");
    let resourcetype = null;
    for (const propstat of propstats) {
      const psChildren = [...propstat.children];
      for (const child of psChildren) {
        if (child.namespaceURI !== DAV || !["status", "prop"].includes(child.localName)) {
          throw fail("invalid-listing", "DAV propstat contains an unexpected element");
        }
      }
      const psStatuses = psChildren.filter((el) => el.namespaceURI === DAV && el.localName === "status");
      const psProps = psChildren.filter((el) => el.namespaceURI === DAV && el.localName === "prop");
      if (psStatuses.length !== 1 || psProps.length !== 1) {
        throw fail("invalid-listing", "DAV propstat must contain exactly one status and one prop");
      }
      if (psStatuses[0].children.length) throw fail("invalid-listing", "DAV status must contain text only");
      const code = parseHttpStatus(psStatuses[0]);
      if (code === null) throw fail("invalid-listing", "DAV propstat has a malformed status");
      if (code < 200 || code >= 300) throw statusFailure(code, "DAV propstat status is not successful");
      const rts = [...psProps[0].children]
        .filter((el) => el.namespaceURI === DAV && el.localName === "resourcetype");
      if (rts.length > 1) throw fail("invalid-listing", "DAV prop repeats resourcetype");
      if (rts.length === 1) {
        if (resourcetype !== null) throw fail("invalid-listing", "DAV response repeats resourcetype across propstats");
        resourcetype = rts[0];
      }
    }
    if (resourcetype === null) throw fail("invalid-listing", "DAV response is missing its resourcetype");
    const rtChildren = [...resourcetype.children];
    for (const child of rtChildren) {
      if (child.namespaceURI !== DAV || child.localName !== "collection" || child.children.length) {
        throw fail("invalid-listing", "DAV resourcetype contains an unexpected child");
      }
    }
    if (rtChildren.length > 1) throw fail("invalid-listing", "DAV resourcetype repeats collection");
    const isCollection = rtChildren.length === 1;
    const isCollectionHref = urls.pathname === prefix || urls.pathname === prefix.slice(0, -1);
    if (isCollectionHref) {
      if (collectionSeen) throw fail("invalid-listing", "Duplicate collection response");
      if (!isCollection) throw fail("invalid-listing", "Collection response is not a DAV:collection");
      collectionSeen = true;
      continue;
    }
    if (isCollection) throw fail("invalid-listing", "Listing contains an unexpected child collection");
    if (!urls.pathname.startsWith(prefix)) throw fail("invalid-listing", "Listing entry is outside the collection");
    const relative = urls.pathname.slice(prefix.length);
    if (!relative || relative.includes("/")) throw fail("invalid-listing", "Listing entry is not a direct child");
    let name;
    try { name = decodeURIComponent(relative); } catch { throw fail("invalid-listing", "Listing name is not valid percent-encoding"); }
    if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\\")
      || /[\u0000-\u001f\u007f]/.test(name)) throw fail("invalid-listing", "Listing entry has an unsafe name");
    if (encodeURIComponent(name) !== relative) throw fail("invalid-listing", "Listing href is not canonical");
    if (seenNames.has(name)) throw fail("invalid-listing", "Listing repeats a child href");
    seenNames.add(name);
    names.push(name);
  }
  if (!collectionSeen) throw fail("invalid-listing", "Listing has no collection response");
  return names;
}
function strictHref(collectionUrl, raw) {
  if (typeof raw !== "string" || !raw.trim() || /[\u0000-\u001f\u007f]/.test(raw)) {
    throw fail("invalid-listing", "Listing entry is missing a safe href");
  }
  const text = raw.trim();
  if (text.includes("\\") || text.includes("?") || text.includes("#") || text.startsWith("//")) {
    throw fail("invalid-listing", "Listing href has an unsafe query, fragment, or path form");
  }
  let rawPath;
  const absolute = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.exec(text);
  if (absolute) {
    const rest = text.slice(absolute[0].length);
    const slash = rest.indexOf("/");
    rawPath = slash < 0 ? "/" : rest.slice(slash);
  } else {
    rawPath = text.startsWith("/") ? text : `/${text}`;
  }
  for (const segment of rawPath.split("/")) {
    if (!segment) continue;
    let decoded;
    try { decoded = decodeURIComponent(segment); } catch { throw fail("invalid-listing", "Listing href is not valid percent-encoding"); }
    if (decoded === "." || decoded === ".." || decoded.includes("/") || decoded.includes("\\")
      || /[\u0000-\u001f\u007f]/.test(decoded)) {
      throw fail("invalid-listing", "Listing href contains a non-canonical path segment");
    }
  }
  let url;
  try { url = new URL(text, collectionUrl); } catch { throw fail("invalid-listing", "Listing href is not a URL"); }
  if (!["http:", "https:"].includes(url.protocol) || url.origin !== collectionUrl.origin
    || url.username || url.password || url.search || url.hash) {
    throw fail("invalid-listing", "Listing href escapes the endpoint origin or path");
  }
  return url;
}
async function propfind(url, auth, budget, signal) {
  const body = '<?xml version="1.0"?><D:propfind xmlns:D="DAV:"><D:prop><D:resourcetype/></D:prop></D:propfind>';
  const res = await send(url, "PROPFIND", { "Content-Type": "application/xml; charset=utf-8", Depth: "1" }, body, auth, budget, MAX_LIST_BYTES, signal);
  return res.status === 404 ? [] : parseListing(res.bytes, url);
}
async function propfindStrict(url, auth, budget, signal) {
  const body = '<?xml version="1.0"?><D:propfind xmlns:D="DAV:"><D:prop><D:resourcetype/></D:prop></D:propfind>';
  const res = await send(url, "PROPFIND", { "Content-Type": "application/xml; charset=utf-8", Depth: "1" }, body, auth, budget, MAX_LIST_BYTES, signal);
  if (res.status === 404) return { status: 404, names: null };
  return { status: res.status, names: parseListingStrict(res.bytes, url), size: res.bytes.length };
}
async function verifySnapshotMark(base, name, auth, budget, signal) {
  try {
    const result = await send(new URL(`lists/log/${name}`, base), "GET", {}, null, auth, budget, 0, signal);
    if (result.status === 404) throw fail("gap", "A listed snapshot mark disappeared during the read");
  } catch (error) {
    if (error?.code === "response-too-large") throw fail("invalid-snapshot-marker", `Snapshot mark ${name} is not empty`);
    throw error;
  }
}
async function getFile(url, auth, budget, optional = false, signal) {
  const res = await send(url, "GET", {}, null, auth, budget, MAX_FILE_BYTES, signal);
  if (res.status === 404) {
    if (optional) return null;
    throw fail("gap", "A listed vault file disappeared during the read");
  }
  return res.bytes;
}
async function readVaultFile(base, path, auth, budget, signal) {
  const bytes = await getFile(new URL(path, base), auth, budget, true, signal);
  if (!bytes) return null;
  const text = decodeUtf8(bytes, "malformed-vault", "vault.json is not valid UTF-8");
  const vault = parseJsonStrict(text, "malformed-vault");
  if (!vault || typeof vault !== "object" || Array.isArray(vault) || !Number.isInteger(vault.format)
    || typeof vault.vault !== "string" || !vault.vault || vault.vault.length > 128 || /[\u0000-\u001f\u007f]/.test(vault.vault)) {
    throw fail("malformed-vault", "vault.json has no valid format and identifier");
  }
  return { vault, bytes };
}
async function unlockEncryptedVault(header, passphrase) {
  try {
    const { unlockSealedVault } = await import("./webdav-seal.mjs");
    return await unlockSealedVault(passphrase, header.vault, header);
  } catch (error) {
    const code = error?.code;
    if (code === "wrong-passphrase") throw fail("wrong-passphrase", "The passphrase does not open the encrypted vault");
    if (code === "vault-unreadable") throw fail("malformed-vault", "Encrypted vault header is not readable");
    if (code === "invalid-input" && /Web Crypto/i.test(error?.message ?? "")) {
      throw fail("crypto-unavailable", "WebCrypto is unavailable for the encrypted vault");
    }
    throw fail("unlock-failed", "Encrypted vault unlock failed");
  }
}
async function logicalFileUrl(base, path) {
  if (typeof path !== "string" || !path || path.startsWith("/") || path.includes("\\")
    || /[\u0000-\u001f\u007f]/.test(path)) {
    throw fail("invalid-path", "Vault file path is unsafe");
  }
  for (const segment of path.split("/")) {
    if (!segment || segment === "." || segment === "..") throw fail("invalid-path", "Vault file path is not canonical");
  }
  const encoded = path.split("/").map(encodeURIComponent).join("/");
  let url;
  try { url = new URL(encoded, base); } catch { throw fail("invalid-path", "Vault file path is not a URL"); }
  if (url.origin !== base.origin || url.pathname !== `${base.pathname}${encoded}`
    || url.username || url.password || url.search || url.hash) {
    throw fail("invalid-path", "Vault file path escapes the endpoint");
  }
  return url;
}
async function physicalPath(base, seal, path) {
  const logicalUrl = await logicalFileUrl(base, path);
  if (!seal) return logicalUrl;
  let physical;
  try { physical = await seal.physicalPath(path); }
  catch { throw fail("invalid-path", "Encrypted vault physical path failed"); }
  if (typeof physical !== "string" || !physical || physical.startsWith("/") || physical.includes("\\")
    || /[\u0000-\u001f\u007f]/.test(physical)) {
    throw fail("invalid-path", "Encrypted vault physical path is unsafe");
  }
  return logicalFileUrl(base, physical);
}
async function getLogicalFile(base, path, auth, budget, seal, signal) {
  const url = await physicalPath(base, seal, path);
  const raw = await getFile(url, auth, budget, false, signal);
  if (!seal) return { raw, logical: raw };
  let opened;
  try { opened = await seal.open(path, raw); }
  catch { throw fail("authentication-failed", `Encrypted vault file failed authentication at ${path}`); }
  if (!(opened instanceof Uint8Array)) throw fail("authentication-failed", `Encrypted vault file failed authentication at ${path}`);
  return { raw, logical: opened };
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
  return Number.isSafeInteger(seq) && seq >= 0 ? { device, seq } : null;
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
async function gunzip(bytes, budget, signal) {
  if (signal?.aborted) throw cancelled();
  const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip")).getReader();
  const abortReader = () => { reader.cancel().catch(() => {}); };
  signal?.addEventListener("abort", abortReader, { once: true });
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      if (signal?.aborted) { try { await reader.cancel(); } catch { /* closed */ } throw cancelled(); }
      const { done, value } = await reader.read();
      if (signal?.aborted) { try { await reader.cancel(); } catch { /* closed */ } throw cancelled(); }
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
    if (signal?.aborted) throw cancelled();
    throw fail("corrupt-batch", "Snapshot is not a complete valid gzip stream");
  } finally {
    signal?.removeEventListener("abort", abortReader);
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
// The browser register Map keys tuples with U+0000 separators. Native key_ok
// accepts U+0000 in a key, but that would make distinct native tuples collide
// in the Map (and lose a register during migration), so reject it on read.
const keyOk = (key) => typeof key === "string" && key.length > 0 && utf8Bytes(key) <= 200
  && !key.includes("\u0000");
function parseChange(line) {
  const raw = parseJsonStrict(line, "corrupt-batch");
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw fail("corrupt-batch", "Change is not an object");
  const keys = Object.keys(raw);
  if (keys.length !== 5 || !["k", "i", "f", "v", "t"].every((key) => key in raw)) throw fail("corrupt-batch", "Change does not have exactly k, i, f, v, t");
  if (!keyOk(raw.k) || !keyOk(raw.i) || !keyOk(raw.f)) throw fail("corrupt-batch", "Change key is empty, over 200 bytes or contains the register separator");
  if (typeof raw.t !== "string" || !HLC.test(raw.t)) throw fail("corrupt-batch", "Change has a non-canonical HLC stamp");
  return { kind: raw.k, id: raw.i, field: raw.f, value: raw.v, stamp: raw.t };
}
async function decodeBatch(bytes, meta, budget, strict = false, signal) {
  if (signal?.aborted) throw cancelled();
  let data = bytes;
  let compressed = false;
  if (meta.kind === "snapshot") {
    compressed = bytes[0] === 0x1f && bytes[1] === 0x8b;
    if (compressed) data = await gunzip(bytes, budget, signal);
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
      if (!device || /[\u0000-\u001f\u007f]/.test(device) || !Number.isSafeInteger(seq) || seq < 0) throw fail("corrupt-batch", "Batch covers entry is invalid");
    }
  } else if (meta.kind === "snapshot") header.covers = {};
  if (meta.kind === "log" && header.covers && Object.keys(header.covers).length) throw fail("corrupt-batch", "A log batch must not carry snapshot covers");
  if (strict && meta.kind === "snapshot") {
    if (!Object.prototype.hasOwnProperty.call(header.covers ?? {}, header.device) || header.covers[header.device] !== header.seq) {
      throw fail("corrupt-batch", "Snapshot coverage of its own device is missing or does not match its sequence");
    }
  }
  if (lines.length !== header.count + 1) throw fail("corrupt-batch", "Batch change count does not match its header");
  return { header, changes: lines.slice(1).map(parseChange) };
}
function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
}
async function sha256Hex(bytes) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw fail("crypto-unavailable", "SHA-256 identity needs WebCrypto in a secure context");
  const digest = await subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function uniqueIndexAdd(index, parsed, entry, label) {
  let bySeq = index.get(parsed.device);
  if (!bySeq) { bySeq = new Map(); index.set(parsed.device, bySeq); }
  if (bySeq.has(parsed.seq)) {
    throw fail("ambiguous-inventory", `Duplicate ${label} ${parsed.device}-${String(parsed.seq).padStart(10, "0")}`);
  }
  bySeq.set(parsed.seq, entry);
}
async function readWebdavInternal({ endpoint, username, password, passphrase, signal } = {}, strict) {
  const base = validateEndpoint(endpoint);
  const auth = authHeader(username, password);
  if (strict && signal?.aborted) throw cancelled();
  const budget = { total: 0 };
  const vaultRead = await readVaultFile(base, "lists/vault.json", auth, budget, strict ? signal : undefined);
  if (!vaultRead) throw fail("vault-not-found", "No lists/vault.json was found at the endpoint");
  const { vault } = vaultRead;
  let seal = null;
  if (vault.format === 4) {
    if (passphrase === undefined || passphrase === null || passphrase === "") {
      throw fail("encrypted-vault", "Encrypted vault requires a passphrase; stopped after vault.json");
    }
    if (!validPassphrase(passphrase)) {
      throw fail("invalid-passphrase", "Passphrase must be a well-formed non-empty string");
    }
    if (!["salt", "nonce", "key"].every((field) => validSealedField(vault[field]))) {
      throw fail("malformed-vault", "Encrypted vault header is missing its wrapped key");
    }
    if (strict && signal?.aborted) throw cancelled();
    seal = await unlockEncryptedVault(vault, passphrase);
  } else if (vault.format !== 2) {
    throw fail("unsupported-vault", `Vault format ${vault.format} is not supported; only formats 2 and 4 are supported`);
  } else if (passphrase !== undefined && passphrase !== null && passphrase !== "") {
    throw fail("vault-changed", "A vault passphrase was supplied but WebDAV returned a plaintext vault");
  }
  if (strict) return readWebdavStrict(base, auth, budget, vaultRead, signal, seal);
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
  if (seal) for (const name of listings.get("lists/log").filter((name) => parseName(name, ".snap"))) {
    await verifySnapshotMark(base, name, auth, budget);
  }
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
    const { logical: bytes } = await getLogicalFile(base, `${entry.dir}/${entry.name}`, auth, budget, seal);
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
        const { logical: bytes } = await getLogicalFile(base, `${entry.dir}/${entry.name}`, auth, budget, seal);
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
async function readWebdavStrict(base, auth, budget, { vault, bytes: vaultBytes }, signal, seal) {
  if (signal?.aborted) throw cancelled();
  const roots = ["lists", "lists/v1"];
  const listings = new Map();
  let listed = 0;
  for (const dir of roots) {
    for (const kind of ["log", "snap"]) {
      const collection = new URL(`${dir}/${kind}/`, base);
      const result = await propfindStrict(collection, auth, budget, signal);
      if (result.status === 404) {
        if (dir === "lists") throw fail("missing-collection", `Required collection ${collection.pathname} is missing`);
        listings.set(`${dir}/${kind}`, { present: false, status: 404, names: [] });
        continue;
      }
      listed += result.names.length;
      if (listed > MAX_FILES * 4) throw fail("too-many-files", "Vault directories list too many entries");
      listings.set(`${dir}/${kind}`, { present: true, status: result.status, names: result.names, size: result.size });
    }
  }
  for (const dir of ["lists/v1"]) {
    for (const kind of ["log", "snap"]) {
      const info = listings.get(`${dir}/${kind}`);
      if (info.names.length) {
        throw fail("migration-needed", "Legacy lists/v1 entries are present; migrate the storage before inventory");
      }
    }
  }
  const logs = new Map(), snaps = new Map(), marks = new Map();
  for (const name of listings.get("lists/log").names) {
    const data = parseName(name, ".jsonl");
    if (data) {
      if (data.seq < 1) throw fail("invalid-inventory-entry", `Log file ${name} has sequence zero`);
      uniqueIndexAdd(logs, data, { root: "lists", dir: "lists/log", name, ...data }, "log file");
      continue;
    }
    const mark = parseName(name, ".snap");
    if (mark) {
      if (seal) await verifySnapshotMark(base, name, auth, budget, signal);
      let set = marks.get(mark.device);
      if (!set) { set = new Set(); marks.set(mark.device, set); }
      if (set.has(mark.seq)) throw fail("ambiguous-inventory", `Duplicate snapshot mark ${name}`);
      set.add(mark.seq);
      continue;
    }
    throw fail("invalid-inventory-entry", `Unexpected entry ${name} in lists/log`);
  }
  for (const name of listings.get("lists/snap").names) {
    const snap = parseName(name, ".jsonl");
    if (!snap) throw fail("invalid-inventory-entry", `Unexpected entry ${name} in lists/snap`);
    uniqueIndexAdd(snaps, snap, { root: "lists", dir: "lists/snap", name, ...snap }, "snapshot");
  }
  const sortedDevices = (map) => [...map.keys()].sort();
  for (const device of sortedDevices(snaps)) {
    if (snaps.get(device).size > 1) throw fail("ambiguous-inventory", `Multiple snapshots exist for ${device}`);
  }
  for (const device of sortedDevices(marks)) {
    if (marks.get(device).size > 1) throw fail("ambiguous-inventory", `Multiple snapshot marks exist for ${device}`);
  }
  for (const device of sortedDevices(logs)) {
    const bySeq = logs.get(device);
    for (const seq of [...bySeq.keys()].sort((a, b) => a - b)) {
      if (snaps.get(device)?.has(seq)) {
        throw fail("ambiguous-inventory", `Log and snapshot both exist for ${device} at sequence ${seq}`);
      }
    }
  }
  for (const device of sortedDevices(snaps)) {
    const snapSeq = [...snaps.get(device).keys()][0];
    const bySeq = logs.get(device);
    if (!bySeq) continue;
    for (const seq of [...bySeq.keys()].sort((a, b) => a - b)) {
      if (seq <= snapSeq) {
        throw fail("ambiguous-inventory", `Log file ${device}-${String(seq).padStart(10, "0")} overlaps snapshot at sequence ${snapSeq}`);
      }
    }
  }
  for (const device of sortedDevices(marks)) {
    const set = marks.get(device);
    for (const markSeq of [...set].sort((a, b) => a - b)) {
      if (!snaps.get(device)?.has(markSeq)) {
        throw fail("missing-snapshot", `Snapshot mark ${device}-${String(markSeq).padStart(10, "0")} has no snapshot file`);
      }
    }
  }
  const registers = new Map(), cursors = new Map(), applied = [], snapshotCovers = {};
  const sources = [{
    kind: "vault", root: "lists", name: "vault.json", path: "lists/vault.json",
    size: vaultBytes.byteLength, sha256: await sha256Hex(vaultBytes),
  }];
  const sourcePaths = ["lists/vault.json"];
  const recordSource = async (kind, entry, raw) => {
    const source = {
      kind, root: entry.root, name: entry.name, path: `${entry.dir}/${entry.name}`,
      ...(entry.device !== undefined ? { device: entry.device } : {}),
      ...(entry.seq !== undefined ? { seq: entry.seq } : {}),
      size: raw.byteLength, sha256: await sha256Hex(raw),
    };
    sources.push(source);
    sourcePaths.push(`${entry.dir}/${entry.name}`);
    return source;
  };
  const mergeStrict = (batch) => {
    for (const change of batch.changes) {
      const key = `${change.kind}\u0000${change.id}\u0000${change.field}`;
      const previous = registers.get(key);
      if (!previous || change.stamp > previous.stamp) {
        registers.set(key, { kind: change.kind, id: change.id, field: change.field, value: change.value, stamp: change.stamp });
      } else if (change.stamp === previous.stamp && canonicalJson(change.value) !== canonicalJson(previous.value)) {
        throw fail("divergent-stamp", `Register ${change.kind}/${change.id}/${change.field} has one stamp with different values`);
      }
    }
  };
  const devices = [...new Set([...logs.keys(), ...snaps.keys(), ...marks.keys()])].sort();
  for (const device of devices) {
    const bySeq = snaps.get(device);
    if (!bySeq) continue;
    const seq = [...bySeq.keys()][0];
    const entry = bySeq.get(seq);
    const { raw, logical: bytes } = await getLogicalFile(base, `${entry.dir}/${entry.name}`, auth, budget, seal, signal);
    if (signal?.aborted) throw cancelled();
    await recordSource("snapshot", entry, raw);
    const batch = await decodeBatch(bytes, { kind: "snapshot", device, seq }, budget, true, signal);
    mergeStrict(batch);
    applied.push({ kind: "snapshot", device, seq, changes: batch.changes.length, root: entry.root });
    snapshotCovers[device] = { ...(batch.header.covers ?? {}) };
    for (const [covered, coveredSeq] of Object.entries(batch.header.covers ?? {})) {
      cursors.set(covered, Math.max(cursors.get(covered) ?? 0, coveredSeq));
    }
    cursors.set(device, Math.max(cursors.get(device) ?? 0, seq));
  }
  // Validate every listed covered log as well: its bytes are part of the
  // inventory identity, and its registers must already be idempotently covered
  // by snapshot state. A covered log that would change state is a conflict.
  const verifyCoveredStrict = (batch, device, seq) => {
    for (const change of batch.changes) {
      const key = `${change.kind}\u0000${change.id}\u0000${change.field}`;
      const previous = registers.get(key);
      if (!previous) {
        throw fail("covered-log-conflict", `Covered log ${device}-${String(seq).padStart(10, "0")} adds an uncovered register`);
      }
      if (change.stamp > previous.stamp) {
        throw fail("covered-log-conflict", `Covered log ${device}-${String(seq).padStart(10, "0")} is newer than snapshot coverage`);
      }
      if (change.stamp === previous.stamp && canonicalJson(change.value) !== canonicalJson(previous.value)) {
        throw fail("divergent-stamp", `Register ${change.kind}/${change.id}/${change.field} has one stamp with different values`);
      }
    }
  };
  for (const device of devices) {
    const bySeq = logs.get(device);
    if (!bySeq) continue;
    const cursor = cursors.get(device) ?? 0;
    for (const seq of [...bySeq.keys()].filter((entrySeq) => entrySeq <= cursor).sort((a, b) => a - b)) {
      const entry = bySeq.get(seq);
      const { raw, logical: bytes } = await getLogicalFile(base, `${entry.dir}/${entry.name}`, auth, budget, seal, signal);
      if (signal?.aborted) throw cancelled();
      await recordSource("log", entry, raw);
      const batch = await decodeBatch(bytes, { kind: "log", device, seq }, budget, true, signal);
      verifyCoveredStrict(batch, device, seq);
    }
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
        const { raw, logical: bytes } = await getLogicalFile(base, `${entry.dir}/${entry.name}`, auth, budget, seal, signal);
        if (signal?.aborted) throw cancelled();
        await recordSource("log", entry, raw);
        const batch = await decodeBatch(bytes, { kind: "log", device, seq: next }, budget, true, signal);
        mergeStrict(batch);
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
  const collections = {};
  const listedPaths = [];
  for (const [key, info] of listings) {
    const names = [...info.names].sort();
    collections[key] = { present: info.present, status: info.status, names };
    for (const name of names) listedPaths.push(`${key}/${name}`);
  }
  listedPaths.push("lists/vault.json");
  listedPaths.sort();
  const cursorsObject = Object.fromEntries([...cursors].sort(([a], [b]) => a.localeCompare(b)));
  const identityManifest = {
    version: 1,
    vault: { format: vault.format, id: vault.vault },
    collections,
    sources: sources.map(({ path, ...source }) => source),
    cursors: cursorsObject,
    registerCount: registers.size,
  };
  if (signal?.aborted) throw cancelled();
  const identity = await sha256Hex(new TextEncoder().encode(canonicalJson(identityManifest)));
  if (signal?.aborted) throw cancelled();
  // Conservative fresh-file allowance for the coordinator: the next log
  // listing must still fit MAX_FILES (including its collection response), the
  // global listing budget, and one maximum-size appended batch in the next
  // strict read's byte budget. Covered logs never add to this allowance.
  const logListingCount = listings.get("lists/log").names.length;
  let appendCapacity = Math.max(0, Math.min(
    MAX_FILES - 1 - logListingCount,
    MAX_FILES * 4 - listed,
  ));
  const maxWireAppend = seal ? sealedWireLength(MAX_APPEND_BATCH_BYTES) : MAX_APPEND_BATCH_BYTES;
  if (MAX_TOTAL_BYTES - budget.total < maxWireAppend + APPEND_LISTING_MARGIN_BYTES
    || MAX_LIST_BYTES - listings.get("lists/log").size < APPEND_LISTING_MARGIN_BYTES) appendCapacity = 0;
  // A single inventory read is a point-in-time snapshot, never proof of an
  // atomic or unchanged store. Callers must re-read and compare identity and
  // the exact vaultHeader bytes before any mutation.
  return {
    endpoint: base.href, vault: { format: vault.format, id: vault.vault, root: "lists" },
    vaultHeader: vaultBytes.slice(),
    strict: true, complete: true, appendCapacity, applied, cursors: cursorsObject, snapshotCovers,
    registers, collections, sources, sourcePaths, listedPaths, identity,
  };
}
export async function readWebdavVault({ endpoint, username, password, passphrase } = {}) {
  return readWebdavInternal({ endpoint, username, password, passphrase }, false);
}
export async function readWebdavInventory({ endpoint, username, password, passphrase, signal } = {}) {
  return readWebdavInternal({ endpoint, username, password, passphrase, signal }, true);
}
