// Explicit W6 manual CalDAV list sync orchestration.
// One selected VTODO collection is bound to one dedicated local list, or an
// existing canonical binding is reused. The pass is explicit only: one shared
// initial strict REPORT, bounded conditional writes, no deletes, no background
// work, no credential storage. All network awaits happen outside IndexedDB
// transactions; each local helper commits one transaction atomically.

import { readVtodoReport } from "./caldav.mjs";
import { normalizeFields } from "./caldav-merge.mjs";
import { decodeVtodo } from "./caldav-simple.mjs";
import {
  CALDAV_STORES,
  canonicalCollectionUrl,
  validateResourceHref,
} from "./caldav-store.mjs";
import {
  applyCaldavAck,
  createCaldavBinding,
  loadCaldavSnapshot,
  recordCaldavAttempt,
} from "./caldav-bindings.mjs";
import { recordToFields, syncVtodo } from "./caldav-sync.mjs";

const [BINDINGS, SIDECARS] = CALDAV_STORES;
const FIELDS = ["title", "notes", "start", "due", "completion"];
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const STRONG_ETAG_RE = /^"[!#-\x7e\x80-\xff]+"$/;
const MAX_WRITES_PER_PASS = 5;
const PRIORITIES = new Set(["none", "low", "medium", "high"]);
const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isStrongEtag = (value) => typeof value === "string" && STRONG_ETAG_RE.test(value);

const request = (req) => new Promise((resolve, reject) => {
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error || new Error("IndexedDB request failed."));
});

const txDone = (tx) => new Promise((resolve, reject) => {
  tx.oncomplete = () => resolve();
  tx.onerror = () => reject(tx.error || new Error("IndexedDB transaction failed."));
  tx.onabort = () => reject(tx.error || new Error("IndexedDB transaction was aborted."));
});

async function runTransaction(db, stores, mode, work) {
  const tx = db.transaction(stores, mode);
  const done = txDone(tx);
  try {
    const result = await work(tx);
    await done;
    return result;
  } catch (error) {
    try { tx.abort(); } catch { /* transaction may already be settled */ }
    await done.catch(() => {});
    throw error;
  }
}

function identityValue(value, field) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || value !== value.trim() || CONTROL_RE.test(value)
    || /[\r\n]/.test(value)) {
    throw new TypeError(`CalDAV selection ${field} must be a non-empty single-line string.`);
  }
  if (/^[a-z][a-z0-9+.-]*:\/\/[^/]*@/i.test(value)) {
    throw new TypeError(`CalDAV selection ${field} must not contain credentials.`);
  }
  // Discovery returns a DAV path (pathname plus query). A principal href must
  // stay a bare path: reject a discovered query/fragment before any request or
  // binding write so credential-bearing query strings can never be persisted.
  if (field === "principal" && /[?#]/.test(value)) {
    throw new TypeError("CalDAV selection principal must not contain a query or fragment.");
  }
  return value;
}

function storedIdentity(binding, field) {
  const value = binding?.[field];
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") throw new TypeError(`Stored CalDAV binding ${field} is invalid.`);
  if (field === "principal" && /[?#]/.test(value)) {
    throw new TypeError("Stored CalDAV binding principal is invalid.");
  }
  return value;
}

function bindingCollection(binding) {
  const raw = binding?.collection;
  if (typeof raw !== "string" || !raw.trim()) {
    throw new TypeError("CalDAV binding collection is required.");
  }
  let canonical;
  try { canonical = canonicalCollectionUrl(raw); } catch {
    throw new TypeError("CalDAV binding collection must be a canonical HTTPS or loopback HTTP collection URL.");
  }
  const legacyMissingSlash = canonical.length > 1 && raw === canonical.slice(0, -1)
    && !["http://", "https://"].includes(raw) && new URL(canonical).pathname !== "/";
  if (raw !== canonical && !legacyMissingSlash) {
    throw new TypeError("CalDAV binding collection must be a canonical HTTPS or loopback HTTP collection URL.");
  }
  return canonical;
}

function collectionIdentity(canonical) {
  try {
    const url = new URL(canonical);
    const path = url.pathname.split("/")
      .map((segment) => decodeURIComponent(segment)).join("/");
    return `${url.origin}${path}`;
  } catch {
    return canonical;
  }
}

function checkBindingIdentity(binding, collection, wantedCollection, wantedPrincipal, wantedUsername) {
  if (wantedCollection !== null && wantedCollection !== collection) {
    const error = new Error("CalDAV binding does not match the selected collection.");
    error.code = "collection-mismatch";
    throw error;
  }
  if (storedIdentity(binding, "principal") !== wantedPrincipal) {
    const error = new Error("CalDAV binding does not match the selected principal.");
    error.code = "account-mismatch";
    throw error;
  }
  if (storedIdentity(binding, "username") !== wantedUsername) {
    const error = new Error("CalDAV binding does not match the selected username.");
    error.code = "account-mismatch";
    throw error;
  }
}

function normalizeSelection(selection) {
  if (!isPlainObject(selection)) throw new TypeError("CalDAV sync selection must be a plain object.");
  const allowed = new Set(["endpoint", "collection", "name", "principal", "username", "password", "signal"]);
  for (const key of Object.keys(selection)) {
    if (!allowed.has(key)) throw new TypeError(`Unsupported CalDAV sync selection field: ${key}`);
  }
  if (typeof selection.endpoint !== "string" || !selection.endpoint.trim()) {
    throw new TypeError("CalDAV sync endpoint must be a non-empty URL string.");
  }
  if (typeof selection.collection !== "string" || !selection.collection) {
    throw new TypeError("CalDAV sync collection must be an absolute collection URL.");
  }
  const collection = canonicalCollectionUrl(selection.collection);
  let name;
  if (selection.name !== undefined && selection.name !== null) {
    if (typeof selection.name !== "string") throw new TypeError("CalDAV selection name must be a string.");
    name = selection.name;
  }
  return {
    endpoint: selection.endpoint,
    collection,
    targetIdentity: collectionIdentity(collection),
    name,
    principal: identityValue(selection.principal, "principal"),
    username: identityValue(selection.username, "username"),
    password: selection.password,
    signal: selection.signal,
  };
}

// The lock key uses the decoded collection path and origin, so percent-encoded
// aliases of the same collection share one exclusive lock. Missing Web Locks
// fails closed instead of allowing two writers into one collection.
async function withCollectionLock(identity, signal, work) {
  const locks = globalThis.navigator?.locks;
  if (!locks || typeof locks.request !== "function") {
    const error = new Error("Exclusive Web Locks are unavailable; CalDAV sync was not started.");
    error.code = "locks-unavailable";
    throw error;
  }
  if (signal?.aborted) {
    const error = new Error("CalDAV sync was cancelled.");
    error.code = "aborted";
    throw error;
  }
  const options = { mode: "exclusive" };
  if (signal) options.signal = signal;
  try {
    return await locks.request(`lists-caldav:${identity}`, options, () => work());
  } catch (error) {
    if (error?.name === "AbortError") {
      const aborted = new Error("CalDAV sync was cancelled.");
      aborted.code = "aborted";
      throw aborted;
    }
    throw error;
  }
}

async function findBindingForCollection(db, targetCollection, targetIdentity) {
  const rows = await runTransaction(db, [BINDINGS], "readonly",
    (tx) => request(tx.objectStore(BINDINGS).getAll()));
  const matches = [];
  for (const row of rows) {
    const canonical = bindingCollection(row);
    if (collectionIdentity(canonical) !== targetIdentity) continue;
    // Decoded identity only detects collisions; a collection alias (for example
    // cal%3A1 vs cal:1) must never silently redirect REPORT/PUT to the stored
    // wire URL. Require the exact canonical wire collection before any network.
    if (canonical !== targetCollection) {
      const error = new Error("CalDAV binding collection alias does not match the selected collection.");
      error.code = "collection-mismatch";
      throw error;
    }
    matches.push({ binding: row, collection: canonical });
  }
  if (matches.length > 1) {
    const error = new Error("This decoded CalDAV collection is bound to more than one local list.");
    error.code = "duplicate-collection";
    throw error;
  }
  return matches.length === 1 ? matches[0] : null;
}

function expectedLocalBaseValue(value) {
  if (!isPlainObject(value)) {
    throw new TypeError("CalDAV expectedLocalBase must be a plain object with baseETag and baseFields.");
  }
  for (const key of Object.keys(value)) {
    if (key !== "baseETag" && key !== "baseFields") {
      throw new TypeError(`Unsupported CalDAV expectedLocalBase field: ${key}`);
    }
  }
  if (!hasOwn(value, "baseETag") || !hasOwn(value, "baseFields")) {
    throw new TypeError("CalDAV expectedLocalBase requires baseETag and baseFields.");
  }
  const baseETag = value.baseETag;
  if (baseETag !== null && !isStrongEtag(baseETag)) {
    throw new TypeError("CalDAV expectedLocalBase.baseETag must be null or a strong quoted ETag.");
  }
  let baseFields = null;
  if (value.baseFields !== null) {
    try { baseFields = normalizeFields(value.baseFields); } catch (error) {
      throw new TypeError(`CalDAV expectedLocalBase.baseFields is invalid: ${error.message}`);
    }
  }
  return { baseETag, baseFields };
}

function localBaselineMatches(sidecar, expected) {
  if ((sidecar.baseETag ?? null) !== expected.baseETag) return false;
  const currentFields = sidecar.baseFields ?? null;
  if (expected.baseFields === null) return currentFields === null;
  if (currentFields === null) return false;
  let normalized;
  try { normalized = normalizeFields(currentFields); } catch { return false; }
  return FIELDS.every((field) => normalized[field] === expected.baseFields[field]);
}

function completionToLocalDone(existingDone, previousCompletion, nextCompletion) {
  const previous = previousCompletion ?? null;
  const next = nextCompletion ?? null;
  if (previous === next) return existingDone;
  if (next === null) return null;
  const date = new Date(next);
  if (!Number.isFinite(date.getTime())) {
    throw new TypeError("Verified CalDAV completion must be a valid UTC timestamp.");
  }
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
    + `T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function selectionIdentityForStored(selection) {
  return { principal: selection.principal, username: selection.username };
}

// Private pull transaction: compare revision, exact local base and absence of
// an attempt before advancing the verified baseline or applying remote fields.
// A newer local revision is never overwritten and remains pending.
async function applyCaldavPull(db, options) {
  const fields = normalizeFields(options.fields);
  if (!isStrongEtag(options.etag)) {
    throw new TypeError("CalDAV pull requires a strong quoted ETag.");
  }
  const expectedLocalBase = expectedLocalBaseValue(options.expectedLocalBase);
  const wantedPrincipal = options.principal ?? null;
  const wantedUsername = options.username ?? null;
  return runTransaction(db, ["tasks", BINDINGS, SIDECARS], "readwrite", async (tx) => {
    const binding = await request(tx.objectStore(BINDINGS).get(options.listId));
    if (!binding) throw new Error("CalDAV list is not bound.");
    const collection = bindingCollection(binding);
    checkBindingIdentity(binding, collection, options.collection, wantedPrincipal, wantedUsername);
    const sidecarStore = tx.objectStore(SIDECARS);
    const current = await request(sidecarStore.get(options.taskId));
    if (!current) return { applied: false, reason: "missing-sidecar", sidecar: null };
    if (current.taskId !== options.taskId || current.listId !== options.listId) {
      return { applied: false, reason: "identity-mismatch", sidecar: current };
    }
    let storedHref;
    try { storedHref = validateResourceHref(collection, current.href); } catch {
      return { applied: false, reason: "identity-mismatch", sidecar: current };
    }
    if (current.uid !== options.uid || storedHref !== options.href) {
      return { applied: false, reason: "identity-mismatch", sidecar: current };
    }
    if (current.revision !== options.revision) {
      return { applied: false, reason: "revision-changed", sidecar: current };
    }
    if (current.attempt !== null && current.attempt !== undefined) {
      return { applied: false, reason: "attempt-present", sidecar: current };
    }
    if (!localBaselineMatches(current, expectedLocalBase)) {
      return { applied: false, reason: "base-changed", sidecar: current };
    }
    if (!Number.isInteger(current.revision) || current.revision < 1) {
      return { applied: false, reason: "identity-mismatch", sidecar: current };
    }
    const updated = {
      ...current,
      baseETag: options.etag,
      baseFields: { ...fields },
      completion: fields.completion,
      dirty: false,
    };
    const taskStore = tx.objectStore("tasks");
    const task = await request(taskStore.get(options.taskId));
    if (!task) throw new Error("CalDAV bound task is missing.");
    if (task.id !== options.taskId || task.list !== options.listId) {
      throw new Error("CalDAV bound task identity does not match the requested task and list.");
    }
    const localFields = normalizeFields({
      title: task.title,
      notes: task.notes,
      start: task.start ?? null,
      due: task.due ?? null,
      completion: current.completion ?? null,
    });
    if (options.applyLocal === true) {
      const done = completionToLocalDone(task.done, current.completion, fields.completion);
      await request(taskStore.put({
        ...task,
        title: fields.title,
        notes: fields.notes,
        start: fields.start,
        due: fields.due,
        done,
      }));
      await request(sidecarStore.put(updated));
      return { applied: true, reason: null, sidecar: updated };
    }
    if (FIELDS.some((field) => localFields[field] !== fields[field])) {
      return { applied: false, reason: "local-changed", sidecar: current };
    }
    // The local fields already equal the verified remote fields; only the
    // remembered baseline/pending flag advances.
    await request(sidecarStore.put(updated));
    return { applied: true, reason: null, sidecar: updated };
  });
}

// Private release transaction for a definitely rejected conditional write:
// clear only the exact matching attempt id and keep the dirty edit intact.
async function releaseCaldavAttempt(db, options) {
  const wantedPrincipal = options.principal ?? null;
  const wantedUsername = options.username ?? null;
  return runTransaction(db, [BINDINGS, SIDECARS], "readwrite", async (tx) => {
    const binding = await request(tx.objectStore(BINDINGS).get(options.listId));
    if (!binding) throw new Error("CalDAV list is not bound.");
    const collection = bindingCollection(binding);
    checkBindingIdentity(binding, collection, options.collection, wantedPrincipal, wantedUsername);
    const store = tx.objectStore(SIDECARS);
    const current = await request(store.get(options.taskId));
    if (!current) return { released: false, reason: "missing-sidecar", sidecar: null };
    if (current.taskId !== options.taskId || current.listId !== options.listId) {
      return { released: false, reason: "identity-mismatch", sidecar: current };
    }
    const stored = current.attempt;
    if (stored === null || stored === undefined) {
      return { released: false, reason: "already-released", sidecar: current };
    }
    if (!isPlainObject(stored) || stored.id !== options.attemptId) {
      return { released: false, reason: "attempt-mismatch", sidecar: current };
    }
    let storedHref;
    try { storedHref = validateResourceHref(collection, current.href); } catch {
      return { released: false, reason: "identity-mismatch", sidecar: current };
    }
    if (stored.uid !== current.uid || stored.href !== storedHref) {
      return { released: false, reason: "attempt-mismatch", sidecar: current };
    }
    const updated = { ...current, attempt: null };
    await request(store.put(updated));
    return { released: true, reason: null, sidecar: updated };
  });
}

// Private result transaction for an acknowledged PUT response: advance only the
// exact stored attempt's resultEtag under its attempt id and task identity.
// This happens before verification, so a later read still knows which server
// revision this attempt produced. Unknown responses perform no update.
async function updateCaldavAttemptResult(db, options) {
  if (!isStrongEtag(options.etag)) {
    throw new TypeError("CalDAV attempt result ETag must be a strong quoted ETag.");
  }
  const wantedPrincipal = options.principal ?? null;
  const wantedUsername = options.username ?? null;
  return runTransaction(db, [BINDINGS, SIDECARS], "readwrite", async (tx) => {
    const binding = await request(tx.objectStore(BINDINGS).get(options.listId));
    if (!binding) throw new Error("CalDAV list is not bound.");
    const collection = bindingCollection(binding);
    checkBindingIdentity(binding, collection, options.collection, wantedPrincipal, wantedUsername);
    const store = tx.objectStore(SIDECARS);
    const current = await request(store.get(options.taskId));
    if (!current) return { updated: false, reason: "missing-sidecar", sidecar: null };
    if (current.taskId !== options.taskId || current.listId !== options.listId) {
      return { updated: false, reason: "identity-mismatch", sidecar: current };
    }
    const stored = current.attempt;
    if (!isPlainObject(stored) || stored.id !== options.attemptId) {
      return { updated: false, reason: "attempt-mismatch", sidecar: current };
    }
    let storedHref;
    try { storedHref = validateResourceHref(collection, current.href); } catch {
      return { updated: false, reason: "identity-mismatch", sidecar: current };
    }
    if (stored.uid !== current.uid || stored.href !== storedHref
      || !Number.isInteger(stored.revision) || stored.revision > current.revision) {
      return { updated: false, reason: "attempt-mismatch", sidecar: current };
    }
    const existing = stored.resultEtag ?? null;
    if (existing !== null && existing !== options.etag) {
      return { updated: false, reason: "result-etag-mismatch", sidecar: current };
    }
    if (existing === options.etag) {
      return { updated: true, reason: null, sidecar: current };
    }
    const updated = { ...current, attempt: { ...stored, resultEtag: options.etag } };
    await request(store.put(updated));
    return { updated: true, reason: null, sidecar: updated };
  });
}

// Private convergence transaction for a dirty sidecar whose edit was reverted:
// clear dirty only under the exact sidecar revision/local-base CAS after
// re-reading the local task and checking local, remote and base fields all
// equal the verified synchronized fields. No task row is written and no PUT.
async function clearCaldavReverted(db, options) {
  const expectedLocalBase = expectedLocalBaseValue(options.expectedLocalBase);
  if (!isStrongEtag(options.etag)) {
    throw new TypeError("CalDAV convergence requires a strong quoted ETag.");
  }
  let remoteFields;
  let mergedFields;
  try {
    remoteFields = normalizeFields(options.remoteFields);
    mergedFields = normalizeFields(options.mergedFields);
  } catch (error) {
    throw new TypeError(`CalDAV convergence fields are invalid: ${error.message}`);
  }
  if (FIELDS.some((field) => remoteFields[field] !== mergedFields[field])) {
    return { cleared: false, reason: "fields-not-converged", sidecar: null };
  }
  const wantedPrincipal = options.principal ?? null;
  const wantedUsername = options.username ?? null;
  return runTransaction(db, ["tasks", BINDINGS, SIDECARS], "readwrite", async (tx) => {
    const binding = await request(tx.objectStore(BINDINGS).get(options.listId));
    if (!binding) throw new Error("CalDAV list is not bound.");
    const collection = bindingCollection(binding);
    checkBindingIdentity(binding, collection, options.collection, wantedPrincipal, wantedUsername);
    const sidecarStore = tx.objectStore(SIDECARS);
    const current = await request(sidecarStore.get(options.taskId));
    if (!current) return { cleared: false, reason: "missing-sidecar", sidecar: null };
    if (current.taskId !== options.taskId || current.listId !== options.listId) {
      return { cleared: false, reason: "identity-mismatch", sidecar: current };
    }
    let storedHref;
    try { storedHref = validateResourceHref(collection, current.href); } catch {
      return { cleared: false, reason: "identity-mismatch", sidecar: current };
    }
    if (current.uid !== options.uid || storedHref !== options.href) {
      return { cleared: false, reason: "identity-mismatch", sidecar: current };
    }
    if (!Number.isInteger(current.revision) || current.revision !== options.revision) {
      return { cleared: false, reason: "revision-changed", sidecar: current };
    }
    if (current.attempt !== null && current.attempt !== undefined) {
      return { cleared: false, reason: "attempt-present", sidecar: current };
    }
    if (!localBaselineMatches(current, expectedLocalBase)) {
      return { cleared: false, reason: "base-changed", sidecar: current };
    }
    if ((current.baseETag ?? null) !== options.etag) {
      return { cleared: false, reason: "base-changed", sidecar: current };
    }
    if (current.baseFields === null || current.baseFields === undefined) {
      return { cleared: false, reason: "fields-not-converged", sidecar: current };
    }
    let baseFields;
    try { baseFields = normalizeFields(current.baseFields); } catch {
      return { cleared: false, reason: "fields-not-converged", sidecar: current };
    }
    if (FIELDS.some((field) => baseFields[field] !== remoteFields[field])) {
      return { cleared: false, reason: "fields-not-converged", sidecar: current };
    }
    if (current.dirty !== true) {
      return { cleared: false, reason: "not-dirty", sidecar: current };
    }
    const taskStore = tx.objectStore("tasks");
    const task = await request(taskStore.get(options.taskId));
    if (!task) throw new Error("CalDAV bound task is missing.");
    if (task.id !== options.taskId || task.list !== options.listId) {
      throw new Error("CalDAV bound task identity does not match the requested task and list.");
    }
    const localFields = normalizeFields({
      title: task.title,
      notes: task.notes,
      start: task.start ?? null,
      due: task.due ?? null,
      completion: current.completion ?? null,
    });
    if (FIELDS.some((field) => localFields[field] !== remoteFields[field])) {
      return { cleared: false, reason: "local-changed", sidecar: current };
    }
    const updated = { ...current, dirty: false };
    await request(sidecarStore.put(updated));
    return { cleared: true, reason: null, sidecar: updated };
  });
}

function remoteItemDetails(collection, item) {
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    return { kind: "unsupported", reason: "malformed-inventory-item" };
  }
  if (item.skipped !== null && item.skipped !== undefined) {
    return { kind: "unsupported", reason: `remote-skipped:${item.skipped}` };
  }
  if (item.supported === false) {
    return { kind: "unsupported", reason: `remote-unsupported:${item.skipped ?? "unsupported"}` };
  }
  let href;
  try {
    href = validateResourceHref(collection, item.url);
    if (href !== item.url || new URL(href).href !== href) throw new Error("href alias");
  } catch {
    return { kind: "unsupported", reason: "non-canonical-href" };
  }
  if (!isStrongEtag(item.etag)) {
    return { kind: "unsupported", reason: "missing-strong-etag" };
  }
  if (typeof item.calendarData !== "string" || !item.calendarData.trim()) {
    return { kind: "unsupported", reason: "remote-missing-calendar-data" };
  }
  let record;
  try {
    record = decodeVtodo(item.calendarData);
  } catch (error) {
    const code = typeof error?.code === "string" ? error.code : "decode-error";
    const property = typeof error?.property === "string" && error.property ? `:${error.property}` : "";
    return { kind: "unsupported", reason: `remote-unsupported:${code}${property}` };
  }
  if (item.preview && typeof item.preview === "object"
    && item.preview.uid !== null && item.preview.uid !== undefined && item.preview.uid !== record.uid) {
    return { kind: "unsupported", reason: "remote-uid-mismatch" };
  }
  let fields;
  try {
    fields = recordToFields(record);
  } catch (error) {
    const code = error?.field ?? error?.code ?? "fields";
    return { kind: "unsupported", reason: `remote-unsupported:${code}` };
  }
  const priority = PRIORITIES.has(record.priority) ? record.priority : "none";
  const tags = Array.isArray(record.tags) ? record.tags.slice() : [];
  return {
    kind: "supported",
    uid: record.uid,
    href,
    etag: item.etag,
    fields,
    priority,
    tags,
    done: completionToLocalDone(null, null, fields.completion),
  };
}

// Private import transaction: every supported unseen remote task is written
// with its task row, order row and clean sidecar in one transaction. Colliding
// stable ids/hrefs are skipped without overwriting local data.
async function importCaldavTasks(db, options) {
  const wantedPrincipal = options.principal ?? null;
  const wantedUsername = options.username ?? null;
  return runTransaction(db, ["lists", "tasks", "order", BINDINGS, SIDECARS], "readwrite", async (tx) => {
    const binding = await request(tx.objectStore(BINDINGS).get(options.listId));
    if (!binding) throw new Error("CalDAV list is not bound.");
    const collection = bindingCollection(binding);
    checkBindingIdentity(binding, collection, options.collection, wantedPrincipal, wantedUsername);
    const list = await request(tx.objectStore("lists").get(options.listId));
    if (!list) throw new Error("Bound CalDAV list is missing.");
    const tasks = tx.objectStore("tasks");
    const sidecars = tx.objectStore(SIDECARS);
    const order = tx.objectStore("order");
    const orderRows = await request(order.getAll());
    let maxOrder = 0;
    for (const row of orderRows) {
      if (Number.isFinite(row?.value)) maxOrder = Math.max(maxOrder, row.value);
    }
    const results = [];
    for (const candidate of options.candidates) {
      const skip = (reason) => results.push({
        imported: false, reason, uid: candidate.uid, href: candidate.href,
      });
      if (await request(tasks.get(candidate.uid))) { skip("task-id-collision"); continue; }
      if (await request(sidecars.get(candidate.uid))) { skip("task-id-collision"); continue; }
      if (await request(sidecars.index("href").get(candidate.href))) { skip("href-collision"); continue; }
      if (await request(sidecars.index("listUid").get([options.listId, candidate.uid]))) {
        skip("uid-collision"); continue;
      }
      const orderValue = Number.isSafeInteger(maxOrder + 1) ? maxOrder + 1 : Date.now() * 1000000;
      const task = {
        id: candidate.uid,
        list: options.listId,
        parent: null,
        title: candidate.fields.title,
        notes: candidate.fields.notes,
        start: candidate.fields.start,
        due: candidate.fields.due,
        remind: null,
        priority: candidate.priority,
        tags: candidate.tags.slice(),
        repeat: null,
        done: candidate.done,
        wontDo: false,
        project: false,
        attachments: [],
      };
      const sidecar = {
        taskId: candidate.uid,
        listId: options.listId,
        uid: candidate.uid,
        href: candidate.href,
        baseETag: candidate.etag,
        baseFields: { ...candidate.fields },
        revision: 1,
        dirty: false,
        completion: candidate.fields.completion,
        attempt: null,
        conflict: null,
      };
      await request(tasks.put(task));
      await request(order.put({ key: `task:${candidate.uid}`, value: orderValue }));
      await request(sidecars.put(sidecar));
      maxOrder = orderValue;
      results.push({
        imported: true, uid: candidate.uid, href: candidate.href,
        taskId: task.id, fields: { ...candidate.fields },
      });
    }
    return results;
  });
}

async function countPendingSidecars(db, listId) {
  return runTransaction(db, [SIDECARS], "readonly", async (tx) => {
    const rows = await request(tx.objectStore(SIDECARS).index("listId").getAll(listId));
    return rows.filter((row) => row?.dirty === true
      || (row?.attempt !== null && row?.attempt !== undefined)).length;
  });
}

function utcStamp(date) {
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}`
    + `T${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
}

function sameBase(sidecar, result) {
  const baseETag = sidecar.baseETag ?? null;
  const nextEtag = result.baseETag ?? null;
  if (baseETag !== nextEtag) return false;
  const previous = sidecar.baseFields ?? null;
  const next = result.baseFields ?? null;
  if (previous === null || next === null) return previous === next;
  let normalizedPrevious;
  let normalizedNext;
  try {
    normalizedPrevious = normalizeFields(previous);
    normalizedNext = normalizeFields(next);
  } catch {
    return false;
  }
  return FIELDS.every((field) => normalizedPrevious[field] === normalizedNext[field]);
}

function annotateCasError(error) {
  const message = typeof error?.message === "string" ? error.message : "";
  if (error && typeof error === "object") {
    if (error.code) return error;
    if (/revision has changed|local baseline has changed/i.test(message)) error.code = "cas-conflict";
    else if (/already recorded/i.test(message)) error.code = "attempt-exists";
  }
  return error;
}

// Explicit manual sync pass for one selected CalDAV VTODO collection.
// selection: {endpoint, collection, name, principal, username, password, signal}.
// Returns counts {completed, partial, conflict, skip, pending, error} plus
// non-secret pass details. Never persists the password.
export async function syncCaldavList(db, selection) {
  if (!db || typeof db.transaction !== "function") {
    throw new TypeError("syncCaldavList requires an IndexedDB database.");
  }
  const selected = normalizeSelection(selection);
  const wantedPrincipal = selected.principal;
  const wantedUsername = selected.username;
  return withCollectionLock(selected.targetIdentity, selected.signal, async () => {
    // Validate any existing binding's exact canonical wire collection before
    // any network request. A decoded-identity alias (for example %3A vs :) is
    // rejected rather than silently REPORT/PUT to the stored alternate URL.
    const existing = await findBindingForCollection(
      db, selected.collection, selected.targetIdentity,
    );
    const collection = selected.collection;
    // Strict inventory is always read before creating a binding or changing any
    // unrelated local data. A failed REPORT leaves local storage untouched.
    let report = await readVtodoReport({
      endpoint: selected.endpoint,
      collection,
      username: wantedUsername ?? undefined,
      password: selected.password ?? undefined,
      signal: selected.signal,
      mode: "inventory",
    });
    let reportCount = 1;
    let listId;
    let matched = existing;
    let createdList = false;
    if (!matched) {
      const options = { collection };
      if (selected.name !== undefined) options.name = selected.name;
      if (wantedPrincipal !== null) options.principal = wantedPrincipal;
      if (wantedUsername !== null) options.username = wantedUsername;
      const created = await createCaldavBinding(db, options);
      listId = created.list.id;
      createdList = true;
      matched = { binding: created.binding, collection };
    } else {
      if (matched.collection !== collection) {
        const error = new Error("CalDAV binding collection alias does not match the selected collection.");
        error.code = "collection-mismatch";
        throw error;
      }
      listId = matched.binding.listId;
    }

    const snapshot = await loadCaldavSnapshot(db, listId, {
      collection,
      principal: wantedPrincipal,
      username: wantedUsername,
    });
    if (snapshot.binding.listId !== listId || snapshot.collection !== collection) {
      throw new Error("CalDAV binding changed while selecting the local list.");
    }

    let sharedReport = report;
    let reportValid = true;
    const invalidateReport = () => { reportValid = false; };
    const readInventory = async (args) => {
      if (reportValid && sharedReport && sharedReport.collection?.url === collection
        && args?.collection === collection) {
        return sharedReport;
      }
      reportCount += 1;
      const next = await readVtodoReport({
        endpoint: args.endpoint,
        collection,
        username: args.username,
        password: args.password,
        signal: args.signal,
        mode: "inventory",
      });
      sharedReport = next;
      reportValid = true;
      return next;
    };

    const counts = { completed: 0, partial: 0, conflict: 0, skip: 0, pending: 0, error: 0 };
    const details = [];
    const imported = [];

    const knownByUid = new Map();
    const knownByHref = new Map();
    const taskById = new Map();
    for (const sidecar of snapshot.sidecars) {
      if (typeof sidecar?.uid === "string") knownByUid.set(sidecar.uid, sidecar);
      if (typeof sidecar?.href === "string") knownByHref.set(sidecar.href, sidecar);
    }
    for (const task of snapshot.tasks) {
      if (typeof task?.id === "string") taskById.set(task.id, task);
    }

    // Classify the shared REPORT. Unsupported unseen objects are reported and
    // left alone. Supported unseen tasks are imported atomically. Known objects
    // are handled by the existing-sidecar loop below.
    const candidates = [];
    const candidateByUid = new Map();
    const candidateByHref = new Map();
    for (const item of sharedReport.items) {
      const previewUid = item?.preview && typeof item.preview.uid === "string"
        ? item.preview.uid : null;
      const known = (typeof item?.url === "string" && knownByHref.has(item.url))
        || (previewUid !== null && knownByUid.has(previewUid));
      if (known) continue;
      const remote = remoteItemDetails(collection, item);
      if (remote.kind !== "supported") {
        counts.skip += 1;
        details.push({ kind: "remote", outcome: "skip", href: item?.url ?? null, reason: remote.reason });
        continue;
      }
      if (knownByUid.has(remote.uid) || candidateByUid.has(remote.uid)
        || candidateByHref.has(remote.href)) {
        counts.conflict += 1;
        details.push({
          kind: "remote", outcome: "conflict", uid: remote.uid, href: remote.href,
          reason: "duplicate-remote-identity",
        });
        continue;
      }
      candidateByUid.set(remote.uid, remote);
      candidateByHref.set(remote.href, remote);
      candidates.push(remote);
    }

    if (candidates.length > 0) {
      try {
        const results = await importCaldavTasks(db, {
          listId,
          collection,
          principal: wantedPrincipal,
          username: wantedUsername,
          candidates,
        });
        for (const item of results) {
          if (item.imported) {
            counts.completed += 1;
            imported.push({ taskId: item.taskId, uid: item.uid, href: item.href });
            details.push({
              kind: "import", outcome: "completed", taskId: item.taskId,
              uid: item.uid, href: item.href,
            });
          } else {
            counts.conflict += 1;
            details.push({
              kind: "import", outcome: "conflict", uid: item.uid, href: item.href,
              reason: item.reason,
            });
          }
        }
      } catch (error) {
        counts.error += candidates.length;
        details.push({
          kind: "import", outcome: "error", reason: "import-failed",
          errorName: error?.name ?? null,
        });
      }
    }

    const orderedSidecars = snapshot.sidecars.slice().sort((left, right) =>
      String(left?.taskId ?? "").localeCompare(String(right?.taskId ?? "")));
    const dtstamp = utcStamp(new Date());
    let writesUsed = 0;

    for (const sidecar of orderedSidecars) {
      if (selected.signal?.aborted) {
        details.push({
          kind: "task", outcome: "pending", taskId: sidecar?.taskId ?? null,
          reason: "aborted",
        });
        break;
      }
      if (!sidecar || typeof sidecar !== "object" || typeof sidecar.taskId !== "string") {
        counts.error += 1;
        details.push({ kind: "task", outcome: "error", reason: "invalid-sidecar" });
        continue;
      }
      const task = taskById.get(sidecar.taskId);
      if (!task) {
        counts.error += 1;
        details.push({
          kind: "task", outcome: "error", taskId: sidecar.taskId,
          uid: sidecar.uid ?? null, reason: "missing-local-task",
        });
        continue;
      }
      const local = {
        title: task.title,
        notes: task.notes,
        start: task.start ?? null,
        due: task.due ?? null,
        completion: sidecar.completion ?? null,
      };
      let savedAttemptId = null;
      let attemptReleased = false;
      const persistAttempt = async (attempt) => {
        if (writesUsed >= MAX_WRITES_PER_PASS) {
          const error = new Error("CalDAV manual sync write cap reached for this pass.");
          error.code = "write-cap";
          throw error;
        }
        let saved;
        try {
          saved = await recordCaldavAttempt(db, {
            taskId: sidecar.taskId,
            listId,
            revision: sidecar.revision,
            expectedLocalBase: {
              baseETag: sidecar.baseETag ?? null,
              baseFields: sidecar.baseFields ?? null,
            },
            attempt,
            principal: wantedPrincipal,
            username: wantedUsername,
          });
        } catch (error) {
          throw annotateCasError(error);
        }
        savedAttemptId = saved.id;
        writesUsed += 1;
        // The PUT is about to start: any later shared read must see the server
        // after this write (verification or next task), never the pre-write REPORT.
        invalidateReport();
        return saved;
      };
      // Settle only the exact persisted attempt as soon as the wire response
      // is known, before verification reads. A sent strong ETag records the
      // resultEtag; a definite 412 releases that attempt but keeps dirty. A
      // lost/unknown response performs neither and stays durable.
      const persistPutResult = async (feedback) => {
        if (!savedAttemptId || !isPlainObject(feedback)) return;
        if (feedback.status === "sent") {
          if (!isStrongEtag(feedback.etag)) return;
          try {
            await updateCaldavAttemptResult(db, {
              taskId: sidecar.taskId,
              listId,
              attemptId: savedAttemptId,
              etag: feedback.etag,
              collection,
              principal: wantedPrincipal,
              username: wantedUsername,
            });
          } catch { /* keep the durable attempt unchanged */ }
          return;
        }
        if (feedback.status === "conflict") {
          try {
            const released = await releaseCaldavAttempt(db, {
              taskId: sidecar.taskId,
              listId,
              attemptId: savedAttemptId,
              collection,
              principal: wantedPrincipal,
              username: wantedUsername,
            });
            if (released?.released === true || released?.reason === "already-released") {
              attemptReleased = true;
            }
          } catch { /* keep the durable attempt for the final release path */ }
        }
      };

      let result;
      try {
        result = await syncVtodo({
          endpoint: selected.endpoint,
          collection,
          sidecar,
          local,
          username: wantedUsername ?? undefined,
          password: selected.password ?? undefined,
          signal: selected.signal,
          dtstamp,
          readInventory,
          persistAttempt,
          persistPutResult,
        });
      } catch (error) {
        counts.error += 1;
        details.push({
          kind: "task", outcome: "error", taskId: sidecar.taskId,
          uid: sidecar.uid ?? null, reason: "sync-runner-failed",
          errorName: error?.name ?? null,
        });
        continue;
      }

      const detail = {
        kind: "task",
        taskId: sidecar.taskId,
        uid: sidecar.uid ?? null,
        status: result.status,
        action: result.action,
        wrote: result.wrote === true,
        reason: result.reason ?? null,
      };

      if (result.status === "synced") {
        let applied;
        try {
          if (result.action === "recover") {
            const storedAttempt = sidecar.attempt;
            const attemptId = isPlainObject(storedAttempt) && typeof storedAttempt.id === "string"
              ? storedAttempt.id : null;
            if (!attemptId) {
              counts.error += 1;
              detail.outcome = "error";
              detail.reason = "missing-attempt-id";
              details.push(detail);
              continue;
            }
            applied = await applyCaldavAck(db, {
              taskId: sidecar.taskId,
              listId,
              attemptId,
              etag: result.ack?.freshEtag ?? result.baseETag,
              fields: result.ack?.freshFields ?? result.fields,
              principal: wantedPrincipal,
              username: wantedUsername,
            });
          } else {
            if (!savedAttemptId || result.ack?.ack !== true) {
              counts.error += 1;
              detail.outcome = "error";
              detail.reason = "missing-verified-ack";
              details.push(detail);
              continue;
            }
            applied = await applyCaldavAck(db, {
              taskId: sidecar.taskId,
              listId,
              attemptId: savedAttemptId,
              etag: result.ack.freshEtag,
              fields: result.ack.freshFields,
              principal: wantedPrincipal,
              username: wantedUsername,
            });
          }
        } catch (error) {
          counts.error += 1;
          detail.outcome = "error";
          detail.reason = "ack-failed";
          detail.errorName = error?.name ?? null;
          details.push(detail);
          continue;
        }
        if (!applied?.applied) {
          counts.error += 1;
          detail.outcome = "error";
          detail.reason = `ack-not-applied:${applied?.reason ?? "unknown"}`;
          details.push(detail);
          continue;
        }
        if (applied.sidecar?.dirty === true) {
          counts.partial += 1;
          detail.outcome = "partial";
          detail.reason = detail.reason ?? "newer-local-edit-preserved";
        } else {
          counts.completed += 1;
          detail.outcome = "completed";
        }
      } else if (result.status === "unchanged" || result.status === "merged") {
        const needsPull = result.applyLocal === true || !sameBase(sidecar, result);
        if (!needsPull) {
          if (sidecar.dirty === true) {
            let cleared;
            try {
              cleared = await clearCaldavReverted(db, {
                taskId: sidecar.taskId,
                listId,
                collection,
                uid: sidecar.uid,
                href: sidecar.href,
                revision: sidecar.revision,
                expectedLocalBase: {
                  baseETag: sidecar.baseETag ?? null,
                  baseFields: sidecar.baseFields ?? null,
                },
                etag: result.baseETag,
                remoteFields: result.baseFields,
                mergedFields: result.fields,
                principal: wantedPrincipal,
                username: wantedUsername,
              });
            } catch (error) {
              counts.error += 1;
              detail.outcome = "error";
              detail.reason = "converge-failed";
              detail.errorName = error?.name ?? null;
              details.push(detail);
              continue;
            }
            if (cleared?.cleared === true) {
              counts.completed += 1;
              detail.outcome = "completed";
            } else {
              counts.partial += 1;
              detail.outcome = "partial";
              detail.reason = detail.reason
                ?? (cleared?.reason ? `revert-${cleared.reason}` : "local-pending");
            }
          } else {
            counts.completed += 1;
            detail.outcome = "completed";
          }
        } else {
          let pulled;
          try {
            pulled = await applyCaldavPull(db, {
              taskId: sidecar.taskId,
              listId,
              collection,
              uid: sidecar.uid,
              href: sidecar.href,
              revision: sidecar.revision,
              expectedLocalBase: {
                baseETag: sidecar.baseETag ?? null,
                baseFields: sidecar.baseFields ?? null,
              },
              etag: result.baseETag,
              fields: result.baseFields,
              applyLocal: result.applyLocal === true,
              principal: wantedPrincipal,
              username: wantedUsername,
            });
          } catch (error) {
            counts.error += 1;
            detail.outcome = "error";
            detail.reason = "pull-failed";
            detail.errorName = error?.name ?? null;
            details.push(detail);
            continue;
          }
          if (!pulled?.applied) {
            if (["revision-changed", "base-changed", "attempt-present", "local-changed"].includes(pulled?.reason)) {
              counts.partial += 1;
              detail.outcome = "partial";
              detail.reason = `pull-${pulled.reason}`;
            } else {
              counts.error += 1;
              detail.outcome = "error";
              detail.reason = `pull-${pulled?.reason ?? "failed"}`;
            }
          } else if (pulled.sidecar?.dirty === true) {
            counts.partial += 1;
            detail.outcome = "partial";
          } else {
            counts.completed += 1;
            detail.outcome = "completed";
          }
        }
      } else if (result.status === "conflict") {
        if (result.clearAttempt === true && result.attempt) {
          if (savedAttemptId && !attemptReleased) {
            try {
              const released = await releaseCaldavAttempt(db, {
                taskId: sidecar.taskId,
                listId,
                attemptId: savedAttemptId,
                collection,
                principal: wantedPrincipal,
                username: wantedUsername,
              });
              if (released?.released === true || released?.reason === "already-released") {
                detail.released = true;
                attemptReleased = true;
              } else {
                detail.released = false;
                detail.releaseReason = released?.reason ?? "unknown";
              }
            } catch (error) {
              detail.releaseError = error?.name ?? null;
            }
          } else if (attemptReleased) {
            detail.released = true;
          }
        }
        counts.conflict += 1;
        detail.outcome = "conflict";
      } else if (result.status === "unsupported" || result.status === "missing") {
        counts.skip += 1;
        detail.outcome = "skip";
        if (result.missing) detail.missing = result.missing;
      } else if (result.status === "unverified") {
        // Uncertain outcome: keep the persisted attempt for a later explicit
        // pass and never retry the PUT in this pass.
        counts.error += 1;
        detail.outcome = "error";
      } else if (result.status === "error") {
        const errorCode = result.error?.code ?? null;
        if (result.reason === "persist-attempt-failed"
          && (errorCode === "write-cap" || errorCode === "cas-conflict" || errorCode === "attempt-exists")) {
          // No attempt was stored and no request was sent. The dirty edit stays
          // pending for a later explicit pass.
          detail.outcome = "pending";
          detail.errorCode = errorCode;
        } else {
          if (result.clearAttempt === true && result.attempt && savedAttemptId) {
            try {
              const released = await releaseCaldavAttempt(db, {
                taskId: sidecar.taskId,
                listId,
                attemptId: savedAttemptId,
                collection,
                principal: wantedPrincipal,
                username: wantedUsername,
              });
              detail.released = released?.released === true || released?.reason === "already-released";
              if (!detail.released) detail.releaseReason = released?.reason ?? "unknown";
            } catch (error) {
              detail.releaseError = error?.name ?? null;
            }
          }
          counts.error += 1;
          detail.outcome = "error";
        }
        if (errorCode) detail.errorCode = errorCode;
      } else {
        counts.error += 1;
        detail.outcome = "error";
        detail.reason = detail.reason ?? "unexpected-status";
      }
      details.push(detail);
    }

    counts.pending = await countPendingSidecars(db, listId);
    return {
      counts,
      listId,
      collection,
      createdList,
      imported,
      writes: writesUsed,
      reports: reportCount,
      details,
    };
  });
}

export { MAX_WRITES_PER_PASS };
