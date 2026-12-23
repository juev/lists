// IndexedDB bookkeeping for CalDAV-bound Lists (W6).
// Plain records only: no network, credentials, clocks of record, or DOM.
//
// Binding record (store caldavBindings, keyPath listId):
//   {listId, collection}  collection is the explicitly selected collection URL.
//     Collection URLs must be canonical absolute HTTPS or loopback HTTP URLs:
//     no credentials/hash/query, and exactly one trailing slash. The edit
//     boundary rejects noncanonical bindings (legacy app fixtures that omit
//     the collection's trailing slash are still read with a canonical resource
//     URL). IndexedDB unique indexes compare raw strings and cannot canonicalize
//     keys, so every future bind/import caller must derive values with
//     canonicalCollectionUrl()/canonicalResourceHref() and write the canonical
//     binding and sidecar hrefs in the same transaction that records the bind.
// Task sidecar record (store caldavTasks, keyPath taskId), exactly:
//   {taskId, listId, uid, href, baseETag, baseFields, revision, dirty,
//    completion, attempt, conflict}
//   href is the direct-child DAV URL; existing resources keep their wire URL.
//   baseFields is the last synced plain {title, notes, start, due, completion}
//   or null before the first sync. completion is the exact local completion
//   normalized to UTC whole seconds (YYYY-MM-DDTHH:MM:SSZ, null while open);
//   an existing stored completion string is preserved verbatim on later edits.
//   attempt/conflict belong to the sync controller.

export const CALDAV_STORES = ["caldavBindings", "caldavTasks"];
const [BINDINGS, SIDECARS] = CALDAV_STORES;

const request = (req) => new Promise((resolve, reject) => {
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error || new Error("IndexedDB request failed."));
});

const newUid = () => (globalThis.crypto?.randomUUID
  ? crypto.randomUUID()
  : `task-${Date.now()}-${Math.random().toString(16).slice(2)}`);

const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const LOCAL_COMPLETION_RE = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2}))?)?$/;

function isLoopbackHost(hostname) {
  const host = hostname.toLowerCase();
  if (host === "localhost" || host === "[::1]" || host === "::1") return true;
  const match = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  return Boolean(match) && match.slice(1).every((part) => Number(part) <= 255);
}

function collectionUrl(input) {
  if (typeof input !== "string" || !input || input !== input.trim()) {
    throw new TypeError("CalDAV collection URL must be an absolute HTTPS or loopback HTTP URL.");
  }
  if (CONTROL_RE.test(input) || input.includes("\\") || input.includes("?") || input.includes("#")) {
    throw new TypeError("CalDAV collection URL must not contain control characters, credentials, a query or a fragment.");
  }
  if (/^[a-z][a-z0-9+.-]*:\/\/[^/]*@/i.test(input)) {
    throw new TypeError("CalDAV collection URL must not embed credentials.");
  }
  const rawPath = input.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, "").split(/[?#]/, 1)[0] || "/";
  for (const rawSegment of rawPath.split("/")) {
    if (!rawSegment) continue;
    let segment;
    try { segment = decodeURIComponent(rawSegment); } catch {
      throw new TypeError("CalDAV collection URL path is malformed.");
    }
    if (/[\\/]/.test(segment) || CONTROL_RE.test(segment)) {
      throw new TypeError("CalDAV collection URL path is not canonical.");
    }
  }
  let url;
  try { url = new URL(input); } catch {
    throw new TypeError("CalDAV collection URL must be an absolute HTTPS or loopback HTTP URL.");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new TypeError("CalDAV collection URL must not contain credentials, a query or a fragment.");
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopbackHost(url.hostname))) {
    throw new TypeError("CalDAV collection URL must use HTTPS or loopback HTTP.");
  }
  if (url.pathname.includes("//")) {
    throw new TypeError("CalDAV collection URL must have exactly one trailing slash.");
  }
  if (!url.pathname.endsWith("/")) url.pathname = `${url.pathname}/`;
  if (url.pathname.includes("//") || !url.pathname.endsWith("/")) {
    throw new TypeError("CalDAV collection URL must have exactly one trailing slash.");
  }
  for (const rawSegment of url.pathname.split("/").slice(1, -1)) {
    let segment;
    try { segment = decodeURIComponent(rawSegment); } catch {
      throw new TypeError("CalDAV collection URL path is malformed.");
    }
    if (!segment || segment === "." || segment === ".." || /[\\/]/.test(segment) || CONTROL_RE.test(segment)) {
      throw new TypeError("CalDAV collection URL path is not canonical.");
    }
  }
  return url.href;
}

// Canonical absolute collection URL used for binding identity. Accepts HTTPS
// or loopback HTTP (matching the read/write adapter) and normalizes the path
// to one trailing slash; rejects URL credentials, query, fragment and aliases.
export function canonicalCollectionUrl(collection) {
  return collectionUrl(collection);
}

// Canonical absolute resource URL for one direct child of the collection.
// The UID is encoded as one path segment, so the identity cannot alias another
// collection, host, parent path or trailing-slash variant.
export function canonicalResourceHref(collection, uid) {
  const base = collectionUrl(collection);
  if (typeof uid !== "string" || !uid || uid !== uid.trim() || CONTROL_RE.test(uid)
    || uid === "." || uid === ".." || /[\\/]/.test(uid)) {
    throw new TypeError("CalDAV resource UID must be a single non-empty path segment.");
  }
  let encoded;
  try { encoded = encodeURIComponent(uid); } catch {
    throw new TypeError("CalDAV resource UID is not a valid Unicode string.");
  }
  if (!encoded || encoded === "." || encoded === "..") {
    throw new TypeError("CalDAV resource UID must be a single non-empty path segment.");
  }
  const href = `${base}${encoded}.ics`;
  const basePath = new URL(base).pathname;
  const url = new URL(href);
  const segment = url.pathname.slice(basePath.length);
  if (url.origin !== new URL(base).origin || url.search || url.hash || !segment
    || segment.includes("/") || decodeURIComponent(segment) !== `${uid}.ics`) {
    throw new TypeError("CalDAV resource URL must be a direct child of the collection.");
  }
  return href;
}

export function validateResourceHref(collection, href) {
  if (collection !== collectionUrl(collection) || typeof href !== "string" || !href.startsWith(collection)) throw invalidResourceHref();
  const encoded = href.slice(collection.length);
  let child;
  try { child = decodeURIComponent(encoded); } catch { throw invalidResourceHref(); }
  if (!child || child === "." || child === ".." || /[\\/]/.test(child) || CONTROL_RE.test(child)
    || /[?#]/.test(encoded) || new URL(href).href !== href) throw invalidResourceHref();
  return href;
}

const invalidResourceHref = () => new TypeError("Stored CalDAV resource href is not canonical for its binding collection.");

function bindingCollection(binding) {
  const raw = binding?.collection;
  if (typeof raw !== "string" || !raw.trim()) {
    throw new TypeError("CalDAV binding collection is required.");
  }
  let canonical;
  try { canonical = collectionUrl(raw); } catch {
    throw new TypeError("CalDAV binding collection must be a canonical HTTPS or loopback HTTP collection URL.");
  }
  // Compatibility with existing app fixtures that store the collection without
  // its single trailing slash. New bind/import callers must still write the
  // canonical value returned by canonicalCollectionUrl().
  const legacyMissingSlash = canonical.length > 1 && raw === canonical.slice(0, -1)
    && !["http://", "https://"].includes(raw) && new URL(canonical).pathname !== "/";
  if (raw !== canonical && !legacyMissingSlash) {
    throw new TypeError("CalDAV binding collection must be a canonical HTTPS or loopback HTTP collection URL.");
  }
  return canonical;
}

// Idempotent version-2 schema. Call from onupgradeneeded before using either store.
export function createCaldavStores(db) {
  if (!db.objectStoreNames.contains(BINDINGS)) {
    const bindings = db.createObjectStore(BINDINGS, { keyPath: "listId" });
    bindings.createIndex("collection", "collection", { unique: true });
  }
  if (!db.objectStoreNames.contains(SIDECARS)) {
    const tasks = db.createObjectStore(SIDECARS, { keyPath: "taskId" });
    tasks.createIndex("href", "href", { unique: true });
    tasks.createIndex("listUid", ["listId", "uid"], { unique: true });
    tasks.createIndex("listId", "listId");
  }
  return db;
}

const isLeapYear = (year) => year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
const daysInMonth = (year, month) =>
  [31, isLeapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];

function localCompletionUtc(done) {
  if (typeof done !== "string") {
    throw new TypeError("CalDAV local completion must be a valid local date or minute.");
  }
  const match = LOCAL_COMPLETION_RE.exec(done);
  if (!match) {
    throw new TypeError("CalDAV local completion must be a valid local date or minute.");
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = match[4] === undefined ? 0 : Number(match[4]);
  const minute = match[5] === undefined ? 0 : Number(match[5]);
  const second = match[6] === undefined ? 0 : Number(match[6]);
  if (year < 1 || year > 9999 || month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)
    || hour > 23 || minute > 59 || second > 59) {
    throw new TypeError("CalDAV local completion must be a real local date and time.");
  }
  const date = new Date(0);
  date.setFullYear(year, month - 1, day);
  date.setHours(hour, minute, second, 0);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day
    || date.getHours() !== hour || date.getMinutes() !== minute || date.getSeconds() !== second) {
    throw new TypeError("CalDAV local completion must be a real local date and time.");
  }
  return `${date.toISOString().slice(0, 19)}Z`;
}

function completionFor(previous, next, current) {
  const wasDone = Boolean(previous?.done);
  const isDone = Boolean(next?.done);
  if (!isDone) return null;
  if ((wasDone || (!previous && current)) && typeof current?.completion === "string") {
    return current.completion;
  }
  return localCompletionUtc(next.done);
}

// Run inside the already-active task/order transaction, which must include both
// CALDAV_STORES. Returns the new sidecar, or null when the list is not bound.
export async function recordCaldavEdit(tx, previous, next) {
  if (!next || typeof next !== "object") return null;
  const taskId = next.id;
  const listId = next.list ?? previous?.list;
  if (typeof taskId !== "string" || !taskId || typeof listId !== "string" || !listId) return null;

  const binding = await request(tx.objectStore(BINDINGS).get(listId));
  if (!binding) return null;
  const collection = bindingCollection(binding);

  const store = tx.objectStore(SIDECARS);
  const current = await request(store.get(taskId));
  const existed = current !== undefined && current !== null;
  const completion = completionFor(previous, next, current);
  const uid = existed ? current.uid : newUid();
  const href = existed ? validateResourceHref(collection, current.href) : canonicalResourceHref(collection, uid);
  if (existed && current.baseETag === null && href !== canonicalResourceHref(collection, uid)) throw invalidResourceHref();
  const sidecar = {
    taskId,
    listId,
    uid,
    href,
    baseETag: existed ? current.baseETag ?? null : null,
    baseFields: existed ? current.baseFields ?? null : null,
    revision: existed ? (Number.isInteger(current.revision) ? current.revision : 0) + 1 : 1,
    dirty: true,
    completion,
    attempt: existed ? current.attempt ?? null : null,
    conflict: existed ? current.conflict ?? null : null,
  };
  await request(store.put(sidecar));
  return sidecar;
}
