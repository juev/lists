// Read-only CalDAV discovery and VTODO preview. No UI, storage, sync or proxy fallback.
const DAV = "DAV:";
const CAL = "urn:ietf:params:xml:ns:caldav";
const MAX_BYTES = 1024 * 1024;
const MAX_ITEMS = 1000;
const TIMEOUT_MS = 15000;

class CaldavError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "CaldavError";
    this.code = code;
    this.status = details.status ?? null;
    this.causeName = details.causeName ?? null;
  }
}
const fail = (code, message, details) => new CaldavError(code, message, details);

function validateEndpoint(input) {
  if (typeof input !== "string" || !input.trim()) throw fail("invalid-endpoint", "CalDAV endpoint must be a URL");
  let url;
  try { url = new URL(input.trim()); } catch { throw fail("invalid-endpoint", "CalDAV endpoint is not a valid URL"); }
  if (url.username || url.password) throw fail("invalid-endpoint", "Endpoint must not embed credentials");
  if (url.hash) throw fail("invalid-endpoint", "Endpoint must not contain a fragment");
  const loopback = ["localhost", "[::1]", "::1"].includes(url.hostname.toLowerCase())
    || /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.test(url.hostname)
      && url.hostname.split(".").slice(1).every((part) => Number(part) <= 255);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw fail("invalid-endpoint", "Use HTTPS or loopback HTTP only");
  }
  return url;
}

function sameOrigin(base, href) {
  let baseUrl;
  try { baseUrl = new URL(String(base)); } catch { throw fail("invalid-href", "Invalid base URL"); }
  if (typeof href !== "string" || !href.trim() || /[\u0000-\u001f\u007f]/.test(href)) {
    throw fail("invalid-href", "Missing or unsafe DAV href");
  }
  let url;
  try { url = new URL(href.trim(), baseUrl); } catch { throw fail("invalid-href", "Invalid DAV href"); }
  if (!["http:", "https:"].includes(url.protocol) || url.origin !== baseUrl.origin) {
    throw fail("invalid-href", "DAV href must stay on the endpoint origin");
  }
  if (url.username || url.password) throw fail("invalid-href", "DAV href must not embed credentials");
  url.hash = "";
  return url;
}

function authHeader(username, password) {
  const hasUser = username !== undefined && username !== null;
  const hasPass = password !== undefined && password !== null;
  if (!hasUser && !hasPass) return null;
  if (!hasUser || !hasPass || typeof username !== "string" || typeof password !== "string"
    || !username || /[\r\n:]/.test(username) || /[\r\n]/.test(password)) {
    throw fail("invalid-credentials", "Invalid Basic auth credentials");
  }
  const bytes = new TextEncoder().encode(`${username}:${password}`);
  return `Basic ${btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""))}`;
}

async function cancel(response) {
  try { await response.body?.cancel(); } catch { /* closed or locked */ }
}

async function readBounded(response) {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_BYTES) {
    await cancel(response);
    throw fail("response-too-large", `CalDAV response exceeds ${MAX_BYTES} bytes`);
  }
  if (!response.body) {
    const text = await response.text();
    if (new TextEncoder().encode(text).byteLength > MAX_BYTES) throw fail("response-too-large", "Response too large");
    return text;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_BYTES) {
        try { await reader.cancel(); } catch { /* already closed */ }
        throw fail("response-too-large", `CalDAV response exceeds ${MAX_BYTES} bytes`);
      }
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    try { reader.releaseLock(); } catch { /* already released */ }
  }
}

async function exchange(url, { signal, ...init }, handle) {
  if (signal?.aborted) throw fail("aborted", "CalDAV request was cancelled");
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(abort, TIMEOUT_MS);
  try {
    let response;
    try {
      response = await fetch(url, {
        ...init, redirect: "error", credentials: "omit", cache: "no-store", signal: controller.signal,
      });
    } catch (error) {
      throw fail("network-or-cors", "Network, CORS or blocked redirect (cannot distinguish)", { causeName: error?.name });
    }
    if (response.status === 401) {
      await cancel(response);
      throw fail("unauthorized", "CalDAV server rejected credentials", { status: 401 });
    }
    return await handle(response);
  } catch (error) {
    if (error instanceof CaldavError) throw error;
    throw fail("network-or-cors", "CalDAV request failed (network, CORS, timeout or redirect)", { causeName: error?.name });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

async function request(url, method, depth, body, auth, signal) {
  const headers = { Accept: "application/xml, text/xml", "Content-Type": "application/xml; charset=utf-8", Depth: depth };
  if (auth) headers.Authorization = auth;
  return exchange(url, { method, headers, body, signal }, async (response) => {
    if (response.status !== 207) {
      await cancel(response);
      throw fail("http-status", `Unexpected HTTP ${response.status}`, { status: response.status });
    }
    return await readBounded(response);
  });
}

const kid = (node, ns, name) => [...node.children].find((el) => el.namespaceURI === ns && el.localName === name) ?? null;
const textOf = (node) => node?.textContent?.trim() || null;
const pathOf = (url) => url.pathname + url.search;

function parsePropstat(propstat) {
  const okStatus = /^HTTP\/\d(?:\.\d)?\s+2\d{2}\b/i.test(textOf(kid(propstat, DAV, "status")) ?? "");
  const prop = kid(propstat, DAV, "prop");
  if (!okStatus || !prop) return null;
  const out = {};
  for (const el of prop.children) {
    if (el.namespaceURI === DAV) {
      if (el.localName === "getetag") out.etag = textOf(el);
      else if (el.localName === "current-user-principal") out.principal = textOf(el.getElementsByTagNameNS(DAV, "href")[0]);
      else if (el.localName === "resourcetype") {
        out.isCalendar = [...el.children].some((child) => child.namespaceURI === CAL && child.localName === "calendar");
      } else if (el.localName === "displayname") out.displayName = el.textContent;
    } else if (el.namespaceURI === CAL) {
      if (el.localName === "calendar-home-set") out.home = textOf(el.getElementsByTagNameNS(DAV, "href")[0]);
      else if (el.localName === "supported-calendar-component-set") {
        out.components = [...el.children]
          .filter((child) => child.namespaceURI === CAL && child.localName === "comp")
          .map((child) => (child.getAttribute("name") ?? "").trim().toUpperCase()).filter(Boolean);
      } else if (el.localName === "calendar-data") out.calendarData = el.textContent ?? "";
    }
  }
  return out;
}

function parseMultistatus(xml) {
  if (typeof xml !== "string") throw fail("malformed-xml", "DAV body is not text");
  const doc = new DOMParser().parseFromString(xml, "application/xml");
  if (doc.getElementsByTagNameNS("*", "parsererror").length
    || !doc.documentElement || doc.documentElement.namespaceURI !== DAV || doc.documentElement.localName !== "multistatus") {
    throw fail("malformed-xml", "Expected a well-formed namespaced DAV:multistatus document");
  }
  const responses = [...doc.documentElement.children].filter((el) => el.namespaceURI === DAV && el.localName === "response");
  if (responses.length > MAX_ITEMS) throw fail("too-many-items", `DAV response exceeds ${MAX_ITEMS} entries`);
  return responses.map((response) => {
    const props = {
      etag: null, principal: null, home: null, isCalendar: null, displayName: null, components: null, calendarData: null,
    };
    for (const propstat of response.children) {
      if (propstat.namespaceURI !== DAV || propstat.localName !== "propstat") continue;
      const parsed = parsePropstat(propstat);
      if (!parsed) continue;
      for (const [key, value] of Object.entries(parsed)) if (props[key] === null && value !== undefined) props[key] = value;
    }
    return { href: textOf(kid(response, DAV, "href")), props };
  });
}

function splitLine(line) {
  let quoted = false;
  let colon = -1;
  for (let index = 0; index < line.length; index += 1) {
    if (line[index] === "\"") quoted = !quoted;
    else if (line[index] === ":" && !quoted) { colon = index; break; }
  }
  if (colon < 1) return null;
  const head = line.slice(0, colon);
  const semi = head.indexOf(";");
  return { name: (semi < 0 ? head : head.slice(0, semi)).trim().toUpperCase(), value: line.slice(colon + 1) };
}

const unescapeText = (value) => value.replace(/\\([\\,;nN])/g, (_, ch) => (ch === "n" || ch === "N" ? "\n" : ch));

function parsePreview(calendarData) {
  const lines = [];
  for (const line of calendarData.split(/\r\n|\n|\r/)) {
    if (line.startsWith(" ") || line.startsWith("\t")) {
      if (!lines.length) return { preview: null, skipped: "malformed-ics" };
      lines[lines.length - 1] += line.slice(1);
    } else lines.push(line);
  }
  const stack = [];
  const todos = [];
  let current = null;
  let sawCalendar = false;
  let malformed = false;
  for (const line of lines) {
    if (!line) continue;
    const parsed = splitLine(line);
    if (!parsed) continue;
    const { name, value } = parsed;
    if (name === "BEGIN") {
      const component = value.trim().toUpperCase();
      if (!component) { malformed = true; break; }
      if (!stack.length) {
        if (component !== "VCALENDAR") return { preview: null, skipped: "not-vcalendar" };
        sawCalendar = true;
      } else if (stack.length === 1 && stack[0] === "VCALENDAR" && component === "VTODO") {
        current = {};
        todos.push(current);
      }
      stack.push(component);
    } else if (name === "END") {
      const component = value.trim().toUpperCase();
      if (!stack.length || stack[stack.length - 1] !== component) { malformed = true; break; }
      if (stack.length === 2 && stack[0] === "VCALENDAR" && component === "VTODO") current = null;
      stack.pop();
    } else if (stack.length === 2 && stack[0] === "VCALENDAR" && stack[1] === "VTODO" && current
      && ["UID", "SUMMARY", "DESCRIPTION", "STATUS"].includes(name) && !(name in current)) {
      current[name] = value;
    }
  }
  if (malformed || stack.length) return { preview: null, skipped: "malformed-ics" };
  if (!sawCalendar) return { preview: null, skipped: "not-vcalendar" };
  if (!todos.length) return { preview: null, skipped: "no-vtodo" };
  if (todos.length > 1) return { preview: null, skipped: "multiple-vtodo" };
  const fields = todos[0];
  const uid = fields.UID ? unescapeText(fields.UID).trim() : "";
  if (!uid) return { preview: null, skipped: "missing-uid" };
  return {
    preview: {
      uid,
      summary: fields.SUMMARY !== undefined ? unescapeText(fields.SUMMARY) : null,
      description: fields.DESCRIPTION !== undefined ? unescapeText(fields.DESCRIPTION) : null,
      status: fields.STATUS !== undefined ? fields.STATUS.trim().toUpperCase() || null : null,
    },
    skipped: null,
  };
}

const XML_HEAD = "<?xml version=\"1.0\"?>";
const PROPFIND_BODY = (extra) => `${XML_HEAD}<D:propfind xmlns:D="DAV:" xmlns:C="${CAL}"><D:prop>${extra}</D:prop></D:propfind>`;
const ROOT_BODY = PROPFIND_BODY("<D:current-user-principal/><D:resourcetype/>");
const PRINCIPAL_BODY = PROPFIND_BODY("<D:resourcetype/><D:displayname/><C:calendar-home-set/>");
const COLLECTION_BODY = PROPFIND_BODY("<D:resourcetype/><D:displayname/><C:supported-calendar-component-set/>");
const REPORT_BODY = `${XML_HEAD}<C:calendar-query xmlns:D="DAV:" xmlns:C="${CAL}"><D:prop><D:getetag/><C:calendar-data/></D:prop>`
  + "<C:filter><C:comp-filter name=\"VCALENDAR\"><C:comp-filter name=\"VTODO\"/></C:comp-filter></C:filter></C:calendar-query>";

export async function discoverCaldav({ endpoint, username, password, signal } = {}) {
  const endpointUrl = validateEndpoint(endpoint);
  const auth = authHeader(username, password);
  const propfind = (url, depth, body) => request(url, "PROPFIND", depth, body, auth, signal);
  const root = parseMultistatus(await propfind(endpointUrl.href, "0", ROOT_BODY));
  const rootResponse = root.find((item) => item.props.principal) ?? root[0];
  if (!rootResponse?.props.principal) throw fail("missing-principal", "Endpoint did not report current-user-principal");
  const principalUrl = sameOrigin(endpointUrl, rootResponse.props.principal);

  const principal = parseMultistatus(await propfind(principalUrl.href, "0", PRINCIPAL_BODY));
  const principalResponse = principal.find((item) => item.props.home) ?? principal[0];
  if (!principalResponse?.props.home) throw fail("missing-home", "Principal did not report calendar-home-set");
  const homeUrl = sameOrigin(principalUrl, principalResponse.props.home);

  const collections = [];
  for (const item of parseMultistatus(await propfind(homeUrl.href, "1", COLLECTION_BODY))) {
    if (!item.href) throw fail("malformed-xml", "DAV response is missing an href");
    const url = sameOrigin(homeUrl, item.href);
    if (!item.props.isCalendar) continue;
    collections.push({ href: pathOf(url), url: url.href,
      displayName: item.props.displayName, components: item.props.components });
  }
  // RFC 4791 §5.2.3: a missing component set does not restrict component types.
  const vtodoCollections = collections.filter((item) => item.components === null || item.components.includes("VTODO"));
  if (!vtodoCollections.length) throw fail("missing-vtodo", "No VTODO-capable calendar collection discovered");
  return {
    endpoint: endpointUrl.href,
    principalHref: pathOf(principalUrl),
    homeHref: pathOf(homeUrl),
    collections,
    vtodoCollections,
  };
}

const isStrongEtag = (value) => typeof value === "string" && /^"[\x21\x23-\x7e\x80-\xff]+"$/.test(value);

export async function putVtodo({
  endpoint, collection, href, calendarData, mode, etag, username, password,
} = {}) {
  const endpointUrl = validateEndpoint(endpoint);
  if (typeof collection !== "string" || !collection.trim()) throw fail("invalid-href", "Selected collection href is required");
  const collectionUrl = sameOrigin(endpointUrl, collection);
  if (!collectionUrl.pathname.endsWith("/") || collectionUrl.search) {
    throw fail("invalid-href", "Selected collection href must be a collection path without a query");
  }
  if (typeof href !== "string" || !href.trim() || href.includes("#")) {
    throw fail("invalid-href", "Missing or invalid target href");
  }
  const targetUrl = sameOrigin(collectionUrl, href);
  if (targetUrl.origin !== endpointUrl.origin || targetUrl.search) {
    throw fail("invalid-target", "Target must be a direct child on the endpoint origin without a query");
  }
  if (!targetUrl.pathname.startsWith(collectionUrl.pathname)) {
    throw fail("invalid-target", "Target must be a direct child of the selected collection");
  }
  const encodedSegment = targetUrl.pathname.slice(collectionUrl.pathname.length);
  let segment;
  try { segment = decodeURIComponent(encodedSegment); } catch { throw fail("invalid-target", "Target path is malformed"); }
  if (!encodedSegment || !segment || segment === "." || segment === ".." || /[\\/]/.test(segment)
    || /[\u0000-\u001f\u007f]/.test(segment)) {
    throw fail("invalid-target", "Target must be a direct child of the selected collection");
  }
  if (mode !== "create" && mode !== "update") throw fail("invalid-mode", "Mode must be create or update");
  if (mode === "create") {
    if (etag !== undefined && etag !== null) throw fail("invalid-etag", "Create mode must not accept an ETag");
  } else if (!isStrongEtag(etag)) {
    throw fail("invalid-etag", "Update requires a strong quoted ETag for If-Match");
  }
  if (typeof calendarData !== "string" || !calendarData.trim()) {
    throw fail("invalid-ics", "Complete iCalendar text is required");
  }
  if (new TextEncoder().encode(calendarData).byteLength > MAX_BYTES) {
    throw fail("request-too-large", `CalDAV body exceeds ${MAX_BYTES} bytes`);
  }
  const auth = authHeader(username, password);
  const headers = { "Content-Type": "text/calendar; charset=utf-8" };
  if (auth) headers.Authorization = auth;
  if (mode === "create") headers["If-None-Match"] = "*";
  else headers["If-Match"] = etag;
  return exchange(targetUrl.href, { method: "PUT", headers, body: calendarData }, async (response) => {
    if (response.status === 412) {
      await cancel(response);
      throw fail("conflict", "CalDAV precondition failed; re-read before retrying", { status: 412 });
    }
    if (![200, 201, 204].includes(response.status)) {
      await cancel(response);
      throw fail("http-status", `Unexpected HTTP ${response.status}`, { status: response.status });
    }
    const rawEtag = response.headers.get("etag");
    const responseEtag = isStrongEtag(rawEtag) ? rawEtag : null;
    await cancel(response);
    return { status: response.status, etag: responseEtag };
  });
}

export async function readVtodoReport({ endpoint, collection, username, password, signal } = {}) {
  const endpointUrl = validateEndpoint(endpoint);
  if (typeof collection !== "string" || !collection.trim()) throw fail("invalid-href", "Selected collection href is required");
  const collectionUrl = sameOrigin(endpointUrl, collection);
  const xml = await request(collectionUrl.href, "REPORT", "1", REPORT_BODY, authHeader(username, password), signal);
  const items = [];
  for (const response of parseMultistatus(xml)) {
    if (!response.href) throw fail("malformed-xml", "DAV response is missing an href");
    const url = sameOrigin(collectionUrl, response.href);
    const calendarData = response.props.calendarData;
    const parsed = typeof calendarData === "string"
      ? parsePreview(calendarData) : { preview: null, skipped: "missing-calendar-data" };
    items.push({
      href: pathOf(url), url: url.href, etag: response.props.etag, calendarData,
      preview: parsed.preview, skipped: parsed.skipped,
    });
  }
  const hrefCounts = new Map();
  for (const item of items) hrefCounts.set(item.href, (hrefCounts.get(item.href) ?? 0) + 1);
  for (const item of items) {
    if (hrefCounts.get(item.href) > 1) Object.assign(item, { preview: null, skipped: "duplicate-href" });
  }
  const uidCounts = new Map();
  for (const item of items) {
    if (item.preview) uidCounts.set(item.preview.uid, (uidCounts.get(item.preview.uid) ?? 0) + 1);
  }
  for (const item of items) {
    if (item.preview && uidCounts.get(item.preview.uid) > 1) Object.assign(item, { preview: null, skipped: "duplicate-uid" });
  }
  return {
    collection: { href: pathOf(collectionUrl), url: collectionUrl.href },
    items,
    skippedCount: items.filter((item) => item.skipped !== null).length,
  };
}
