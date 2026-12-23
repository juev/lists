// Explicit W6 CalDAV binding creation and sync-side IndexedDB helpers.
// Records never contain passwords, authorization headers, or other secrets.
// Every helper uses the caller-supplied version-2 database and only local
// IndexedDB transactions: no network awaits and no deletes.

import {
  CALDAV_STORES,
  canonicalCollectionUrl,
  validateResourceHref,
} from "./caldav-store.mjs";
import { normalizeFields } from "./caldav-merge.mjs";

const [BINDINGS, SIDECARS] = CALDAV_STORES;
const FIELDS = ["title", "notes", "start", "due", "completion"];
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const STRONG_ETAG_RE = /^"[\x21\x23-\x7e\x80-\xff]+"$/;
const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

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

const newId = () => (globalThis.crypto?.randomUUID
  ? crypto.randomUUID()
  : `id-${Date.now()}-${Math.random().toString(16).slice(2)}`);

function assertOptions(options, allowed, label) {
  if (!isPlainObject(options)) throw new TypeError(`CalDAV ${label} options must be a plain object.`);
  for (const key of Object.keys(options)) {
    if (!allowed.has(key)) throw new TypeError(`Unsupported CalDAV ${label} option: ${key}`);
  }
}

function identityValue(value, field) {
  if (typeof value !== "string" || !value || value !== value.trim() || CONTROL_RE.test(value)
    || /[\r\n]/.test(value)) {
    throw new TypeError(`CalDAV binding ${field} must be a non-empty single-line string.`);
  }
  if (/^[a-z][a-z0-9+.-]*:\/\/[^/]*@/i.test(value)) {
    throw new TypeError(`CalDAV binding ${field} must not contain credentials.`);
  }
  return value;
}

function requestedIdentity(value, field) {
  if (value === undefined || value === null || value === "") return null;
  return identityValue(value, field);
}

function storedIdentity(binding, field) {
  const value = binding?.[field];
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") throw new TypeError(`Stored CalDAV binding ${field} is invalid.`);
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

// Decoded pathname identity for duplicate detection only. The canonical wire URL
// returned by canonicalCollectionUrl() is what gets stored; percent-encoded
// unreserved aliases that decode to the same path cannot create another binding.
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

function accountError(field) {
  const error = new Error(`CalDAV binding does not match the selected ${field === "username" ? "username" : "account"}.`);
  error.code = "account-mismatch";
  return error;
}

function checkBindingIdentity(binding, collection, wantedCollection, wantedPrincipal, wantedUsername) {
  if (wantedCollection !== null && wantedCollection !== collection) {
    const error = new Error("CalDAV binding does not match the selected collection.");
    error.code = "collection-mismatch";
    throw error;
  }
  const storedPrincipal = storedIdentity(binding, "principal");
  if (storedPrincipal !== null) {
    if (wantedPrincipal === null || wantedPrincipal !== storedPrincipal) throw accountError("principal");
  } else if (wantedPrincipal !== null) {
    throw accountError("principal");
  }
  const storedUsername = storedIdentity(binding, "username");
  if (storedUsername !== null) {
    if (wantedUsername === null || wantedUsername !== storedUsername) throw accountError("username");
  } else if (wantedUsername !== null) {
    throw accountError("username");
  }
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
  if (baseETag !== null && (typeof baseETag !== "string" || !STRONG_ETAG_RE.test(baseETag))) {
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

function localFieldsFromTask(task, sidecar) {
  if (!isPlainObject(task)) return null;
  let fields;
  try {
    fields = normalizeFields({
      title: task.title,
      notes: task.notes,
      start: task.start ?? null,
      due: task.due ?? null,
      completion: sidecar?.completion ?? null,
    });
  } catch {
    return null;
  }
  const done = task.done;
  const open = done === null || done === undefined || done === false || done === "";
  if (typeof done !== "string" && !open) return null;
  if (open !== (fields.completion === null)) return null;
  return fields;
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

// Explicitly bind a selected absolute collection URL to a fresh local list.
// Creation is atomic with its list/order rows and rejects equal decoded path
// aliases, including legacy bindings stored without the trailing slash.
export async function createCaldavBinding(db, options) {
  assertOptions(options, new Set(["collection", "name", "principal", "username"]), "binding");
  const collection = canonicalCollectionUrl(options.collection);
  let name = "CalDAV list";
  if (options.name !== undefined) {
    if (typeof options.name !== "string") throw new TypeError("CalDAV list name must be a string.");
    name = options.name.trim() || "CalDAV list";
  }
  const principal = requestedIdentity(options.principal, "principal");
  const username = requestedIdentity(options.username, "username");
  const targetIdentity = collectionIdentity(collection);

  return runTransaction(db, ["lists", "order", BINDINGS], "readwrite", async (tx) => {
    const bindings = tx.objectStore(BINDINGS);
    const existing = await request(bindings.getAll());
    for (const row of existing) {
      const otherCollection = bindingCollection(row);
      if (collectionIdentity(otherCollection) === targetIdentity) {
        const error = new Error("This CalDAV collection is already bound to a local list.");
        error.code = "duplicate-collection";
        throw error;
      }
    }

    const lists = tx.objectStore("lists");
    let listId = newId();
    while (await request(lists.get(listId))) listId = newId();
    const list = {
      id: listId, name, color: "", icon: "", archived: false, sort: "due",
      showDone: false, defaultPriority: "none", defaultDueToday: false,
    };
    const binding = { listId, collection };
    if (principal !== null) binding.principal = principal;
    if (username !== null) binding.username = username;

    await request(lists.put(list));
    await request(tx.objectStore("order").put({ key: `list:${listId}`, value: Date.now() * 1000000 }));
    try {
      await request(bindings.add(binding));
    } catch (error) {
      if (error?.name === "ConstraintError") {
        const duplicate = new Error("This CalDAV collection is already bound to a local list.");
        duplicate.code = "duplicate-collection";
        throw duplicate;
      }
      throw error;
    }
    return { list, binding };
  });
}

// Read one bound list's binding, list row, sidecars and tasks atomically.
// Returns null when the list is unbound. Optional collection/principal/username
// assertions reject a selection made under another collection or account.
export async function loadCaldavSnapshot(db, listId, options = {}) {
  if (typeof listId !== "string" || !listId) throw new TypeError("CalDAV list id is required.");
  assertOptions(options, new Set(["collection", "principal", "username"]), "snapshot");
  const wantedCollection = options.collection !== undefined
    ? canonicalCollectionUrl(options.collection) : null;
  const wantedPrincipal = requestedIdentity(options.principal, "principal");
  const wantedUsername = requestedIdentity(options.username, "username");

  return runTransaction(db, ["lists", "tasks", BINDINGS, SIDECARS], "readonly", async (tx) => {
    const bindingRow = await request(tx.objectStore(BINDINGS).get(listId));
    if (!bindingRow) return null;
    const collection = bindingCollection(bindingRow);
    const binding = { ...bindingRow };
    checkBindingIdentity(binding, collection, wantedCollection, wantedPrincipal, wantedUsername);
    const list = await request(tx.objectStore("lists").get(listId));
    if (!list) throw new Error("Bound CalDAV list is missing.");
    const sidecars = await request(tx.objectStore(SIDECARS).index("listId").getAll(listId));
    const allTasks = await request(tx.objectStore("tasks").getAll());
    const tasks = allTasks.filter((task) => task?.list === listId);
    return { binding, collection, list, sidecars, tasks };
  });
}

// Compare-and-set one immutable attempt under the exact stored revision,
// explicit local baseline, and task identity. attempt.baseETag is the
// conditional server revision for this PUT and may differ on a disjoint merge.
export async function recordCaldavAttempt(db, options) {
  assertOptions(options, new Set([
    "taskId", "listId", "revision", "expectedLocalBase", "attempt", "principal", "username",
  ]), "attempt");
  if (typeof options.taskId !== "string" || !options.taskId) throw new TypeError("CalDAV task id is required.");
  if (typeof options.listId !== "string" || !options.listId) throw new TypeError("CalDAV list id is required.");
  if (!Number.isInteger(options.revision) || options.revision < 1) {
    throw new TypeError("CalDAV attempt revision must be a positive integer.");
  }
  const expectedLocalBase = expectedLocalBaseValue(options.expectedLocalBase);
  if (!isPlainObject(options.attempt)) throw new TypeError("CalDAV attempt must be a plain object.");
  const input = options.attempt;
  for (const key of Object.keys(input)) {
    if (!["id", "revision", "uid", "href", "fields", "body", "baseETag", "resultEtag"].includes(key)) {
      throw new TypeError(`Unsupported CalDAV attempt field: ${key}`);
    }
  }
  if (typeof input.uid !== "string" || !input.uid) throw new TypeError("CalDAV attempt uid is required.");
  if (typeof input.href !== "string" || !input.href) throw new TypeError("CalDAV attempt href is required.");
  if (!hasOwn(input, "body")) throw new TypeError("CalDAV attempt body is required.");
  if (typeof input.body !== "string" || !input.body.trim() || input.body.includes("\u0000")) {
    throw new TypeError("CalDAV attempt body must be a non-empty encoded string.");
  }
  const body = input.body;
  if (!hasOwn(input, "baseETag")) throw new TypeError("CalDAV attempt baseETag is required.");
  if (!hasOwn(input, "resultEtag")) throw new TypeError("CalDAV attempt resultEtag is required.");
  const baseETag = input.baseETag;
  const resultEtag = input.resultEtag;
  if (baseETag !== null && (typeof baseETag !== "string" || !STRONG_ETAG_RE.test(baseETag))) {
    throw new TypeError("CalDAV attempt baseETag must be null or a strong quoted ETag.");
  }
  if (resultEtag !== null && (typeof resultEtag !== "string" || !STRONG_ETAG_RE.test(resultEtag))) {
    throw new TypeError("CalDAV attempt resultEtag must be null or a strong quoted ETag.");
  }
  const fields = normalizeFields(input.fields);
  if (input.id !== undefined && (typeof input.id !== "string" || !input.id || input.id !== input.id.trim()
    || CONTROL_RE.test(input.id))) {
    throw new TypeError("CalDAV attempt id must be a non-empty single-line string.");
  }
  if (input.revision !== undefined && input.revision !== options.revision) {
    throw new TypeError("CalDAV attempt revision must match the compare-and-set revision.");
  }
  const id = input.id === undefined ? newId() : input.id;
  const wantedPrincipal = requestedIdentity(options.principal, "principal");
  const wantedUsername = requestedIdentity(options.username, "username");

  return runTransaction(db, ["tasks", BINDINGS, SIDECARS], "readwrite", async (tx) => {
    const bindingRow = await request(tx.objectStore(BINDINGS).get(options.listId));
    if (!bindingRow) throw new Error("CalDAV list is not bound.");
    const collection = bindingCollection(bindingRow);
    checkBindingIdentity(bindingRow, collection, null, wantedPrincipal, wantedUsername);
    const href = validateResourceHref(collection, input.href);

    const store = tx.objectStore(SIDECARS);
    const current = await request(store.get(options.taskId));
    if (!current) throw new Error("CalDAV task sidecar is missing.");
    if (current.taskId !== options.taskId || current.listId !== options.listId) {
      throw new Error("CalDAV task sidecar identity does not match the requested task and list.");
    }
    if (!Number.isInteger(current.revision) || current.revision !== options.revision) {
      throw new Error("CalDAV task revision has changed since the attempt was prepared.");
    }
    if (!localBaselineMatches(current, expectedLocalBase)) {
      throw new Error("CalDAV task local baseline has changed since the attempt was prepared.");
    }
    const currentHref = validateResourceHref(collection, current.href);
    if (current.uid !== input.uid || currentHref !== href) {
      throw new Error("CalDAV attempt identity does not match the stored task identity.");
    }
    if (current.dirty !== true) throw new Error("CalDAV task has no pending local edit to send.");
    if (current.attempt !== null && current.attempt !== undefined) {
      throw new Error("A CalDAV attempt is already recorded for this task.");
    }

    const task = await request(tx.objectStore("tasks").get(options.taskId));
    if (!task) throw new Error("CalDAV bound task is missing.");
    if (task.id !== options.taskId || task.list !== options.listId) {
      throw new Error("CalDAV bound task identity does not match the requested task and list.");
    }
    const observedLocalFields = localFieldsFromTask(task, current);
    if (!observedLocalFields) {
      throw new TypeError("CalDAV task local fields are malformed.");
    }

    const attempt = {
      id,
      revision: current.revision,
      uid: current.uid,
      href,
      fields,
      body,
      baseETag,
      resultEtag,
      observedLocalFields,
    };
    await request(store.put({ ...current, attempt }));
    return attempt;
  });
}

// Apply a verified acknowledgement only to the matching stored attempt.
// Same-revision tasks receive the verified merged fields atomically with the
// cleared dirty flag; newer revisions keep their task and pending state intact.
export async function applyCaldavAck(db, options) {
  assertOptions(options, new Set(["taskId", "listId", "attemptId", "etag", "fields", "principal", "username"]), "ack");
  if (typeof options.taskId !== "string" || !options.taskId) throw new TypeError("CalDAV task id is required.");
  if (typeof options.listId !== "string" || !options.listId) throw new TypeError("CalDAV list id is required.");
  if (typeof options.attemptId !== "string" || !options.attemptId) throw new TypeError("CalDAV attempt id is required.");
  if (typeof options.etag !== "string" || !STRONG_ETAG_RE.test(options.etag)) {
    throw new TypeError("Verified CalDAV acknowledgement requires a strong quoted ETag.");
  }
  if (options.fields === undefined) {
    throw new TypeError("Verified CalDAV acknowledgement requires verified fields.");
  }
  const ackFields = normalizeFields(options.fields);
  const wantedPrincipal = requestedIdentity(options.principal, "principal");
  const wantedUsername = requestedIdentity(options.username, "username");

  return runTransaction(db, ["tasks", BINDINGS, SIDECARS], "readwrite", async (tx) => {
    const bindingRow = await request(tx.objectStore(BINDINGS).get(options.listId));
    if (!bindingRow) throw new Error("CalDAV list is not bound.");
    const collection = bindingCollection(bindingRow);
    checkBindingIdentity(bindingRow, collection, null, wantedPrincipal, wantedUsername);
    const store = tx.objectStore(SIDECARS);
    const current = await request(store.get(options.taskId));
    if (!current) return { applied: false, reason: "missing", sidecar: null };
    if (current.taskId !== options.taskId || current.listId !== options.listId) {
      return { applied: false, reason: "identity-mismatch", sidecar: current };
    }
    const currentHref = validateResourceHref(collection, current.href);
    const stored = current.attempt;
    if (!isPlainObject(stored) || stored.id !== options.attemptId) {
      return { applied: false, reason: "attempt-mismatch", sidecar: current };
    }
    if (stored.uid !== current.uid || stored.href !== currentHref
      || !Number.isInteger(stored.revision) || stored.revision > current.revision) {
      return { applied: false, reason: "identity-mismatch", sidecar: current };
    }
    let attemptFields;
    try {
      attemptFields = normalizeFields(stored.fields);
    } catch {
      return { applied: false, reason: "attempt-mismatch", sidecar: current };
    }
    if (FIELDS.some((field) => ackFields[field] !== attemptFields[field])) {
      return { applied: false, reason: "fields-mismatch", sidecar: current };
    }
    const storedBaseETag = stored.baseETag ?? null;
    if (storedBaseETag !== null && storedBaseETag === options.etag) {
      return { applied: false, reason: "etag-not-advanced", sidecar: current };
    }
    const currentBaseETag = current.baseETag ?? null;
    if (currentBaseETag !== null && currentBaseETag === options.etag) {
      return { applied: false, reason: "etag-not-advanced", sidecar: current };
    }
    const storedResult = stored.resultEtag ?? null;
    if (storedResult !== null) {
      if (typeof storedResult !== "string" || !STRONG_ETAG_RE.test(storedResult)) {
        return { applied: false, reason: "attempt-mismatch", sidecar: current };
      }
      if (storedResult !== options.etag) {
        return { applied: false, reason: "etag-mismatch", sidecar: current };
      }
    }

    let observedLocalFields;
    try {
      observedLocalFields = normalizeFields(stored.observedLocalFields);
    } catch {
      return { applied: false, reason: "malformed-state", sidecar: current };
    }
    if (!Number.isInteger(current.revision) || current.revision < 1) {
      return { applied: false, reason: "malformed-state", sidecar: current };
    }

    const taskStore = tx.objectStore("tasks");
    const task = await request(taskStore.get(options.taskId));
    if (!task) return { applied: false, reason: "identity-mismatch", sidecar: current };
    if (task.id !== options.taskId || task.list !== options.listId) {
      return { applied: false, reason: "identity-mismatch", sidecar: current };
    }
    const actualLocalFields = localFieldsFromTask(task, current);
    if (!actualLocalFields) {
      return { applied: false, reason: "malformed-state", sidecar: current };
    }

    // Three-way acknowledgement: carry each verified remote-only field when
    // the local side still matches what the attempt observed; keep newer local
    // values and leave them pending against the advanced remote baseline.
    const mergedFields = {};
    let pendingLocal = false;
    for (const field of FIELDS) {
      const localValue = actualLocalFields[field];
      const value = localValue === observedLocalFields[field] ? ackFields[field] : localValue;
      mergedFields[field] = value;
      if (value !== ackFields[field]) pendingLocal = true;
    }
    const done = completionToLocalDone(task.done, actualLocalFields.completion, mergedFields.completion);
    const updatedTask = {
      ...task,
      title: mergedFields.title,
      notes: mergedFields.notes,
      start: mergedFields.start,
      due: mergedFields.due,
      done,
    };
    await request(taskStore.put(updatedTask));
    const updated = {
      ...current,
      baseETag: options.etag,
      baseFields: ackFields,
      attempt: null,
      completion: mergedFields.completion,
      dirty: pendingLocal,
    };
    await request(store.put(updated));
    return { applied: true, reason: null, sidecar: updated };
  });
}
