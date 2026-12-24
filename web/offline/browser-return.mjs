// Pure read-only three-way browser return preview (WW6).
// No network, IndexedDB, credentials, clocks, writes, deletes, attachments,
// Trash, list or filter data. Inputs are a native version-1 JSON baseline, the
// current browser version-1 export and one strict format-2 or format-4 vault inventory.
// The native register projection helpers from webdav-map.mjs are reused.
import {
  WebdavMapError,
  normalizeNotes,
  projectWebdavList,
} from "./webdav-map.mjs";

export class BrowserReturnError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "BrowserReturnError";
    this.code = code;
    this.field = details.field ?? null;
    this.reasons = details.reasons ?? null;
  }
}

const fail = (code, message, details) => {
  throw new BrowserReturnError(code, message, details);
};

const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

const DIGITS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const LONE_SURROGATE = /[\uD800-\uDFFF]/u;

const TASK_KEYS = new Set([
  "id", "list", "parent", "title", "notes", "start", "due", "remind",
  "priority", "tags", "repeat", "done", "wontDo", "project", "attachments",
]);
const IGNORED_TASK_FIELDS = new Set([
  "id", "createdAt", "updatedAt", "importedAt", "exported", "modifiedAt",
  "order", "pos", "stamp", "stamps",
]);
const REFERENCE_IGNORED_FIELDS = new Set(["title", "notes", "name"]);
const PRIORITIES = new Set(["none", "low", "medium", "high"]);
const SORTS = new Set(["manual", "due", "priority", "title", "start"]);

function cloneJson(value) {
  if (Array.isArray(value)) return value.map(cloneJson);
  if (isPlainObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, cloneJson(item)]));
  }
  return value;
}

function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
}

// Rust order::between(lo, None) copies the leading z's, then picks a midpoint.
function nextPosition(lo) {
  const prefix = /^z*/.exec(lo)[0];
  const low = prefix.length === lo.length ? 0 : DIGITS.indexOf(lo[prefix.length]);
  return prefix + DIGITS[Math.floor((low + DIGITS.length) / 2)];
}

function validateList(list, code) {
  if (!isPlainObject(list) || typeof list.id !== "string" || !list.id
    || list.id.includes("\u0000")) {
    fail(code, "Export list id must be a non-empty string without NUL");
  }
  for (const field of ["name", "color", "icon"]) {
    if (list[field] !== undefined && typeof list[field] !== "string") {
      fail(code, `Export list ${list.id} field ${field} must be a string`);
    }
  }
  for (const field of ["archived", "showDone", "defaultDueToday"]) {
    if (list[field] !== undefined && typeof list[field] !== "boolean") {
      fail(code, `Export list ${list.id} field ${field} must be a boolean`);
    }
  }
  if (list.sort !== undefined && !SORTS.has(list.sort)) {
    fail(code, `Export list ${list.id} has an unsupported sort`);
  }
  if (list.defaultPriority !== undefined && !PRIORITIES.has(list.defaultPriority)) {
    fail(code, `Export list ${list.id} has an unsupported defaultPriority`);
  }
}

function validateTask(task, code, listsById) {
  if (!isPlainObject(task) || typeof task.id !== "string" || !task.id
    || task.id.includes("\u0000")) {
    fail(code, "Export task id must be a non-empty string without NUL");
  }
  if (typeof task.list !== "string" || !task.list
    || (task.list !== "inbox" && !listsById.has(task.list))) {
    fail(code, `Export task ${task.id} must refer to a list in the file or inbox`);
  }
  if (typeof task.title !== "string" || !task.title.trim()) {
    fail(code, `Export task ${task.id} needs a non-empty title`);
  }
  if (task.notes !== undefined && typeof task.notes !== "string") {
    fail(code, `Export task ${task.id} notes must be a string`);
  }
  if (task.parent !== undefined && task.parent !== null && typeof task.parent !== "string") {
    fail(code, `Export task ${task.id} parent must be null or a string`);
  }
  for (const field of ["start", "due", "remind", "done"]) {
    if (task[field] !== undefined && task[field] !== null && typeof task[field] !== "string") {
      fail(code, `Export task ${task.id} field ${field} must be a date string or null`);
    }
  }
  if (task.priority !== undefined && !PRIORITIES.has(task.priority)) {
    fail(code, `Export task ${task.id} has an unsupported priority`);
  }
  if (task.tags !== undefined && (!Array.isArray(task.tags)
    || task.tags.some((tag) => typeof tag !== "string"))) {
    fail(code, `Export task ${task.id} tags must be an array of strings`);
  }
  if (task.wontDo !== undefined && typeof task.wontDo !== "boolean") {
    fail(code, `Export task ${task.id} wontDo must be a boolean`);
  }
  if (task.project !== undefined && typeof task.project !== "boolean") {
    fail(code, `Export task ${task.id} project must be a boolean`);
  }
  if (task.repeat !== undefined && task.repeat !== null && !isPlainObject(task.repeat)) {
    fail(code, `Export task ${task.id} repeat must be an object or null`);
  }
  if (task.attachments !== undefined) {
    if (!Array.isArray(task.attachments)) {
      fail(code, `Export task ${task.id} attachments must be an array`);
    }
    for (const attachment of task.attachments) {
      if (!isPlainObject(attachment) || typeof attachment.name !== "string"
        || typeof attachment.mime !== "string"
        || !Number.isSafeInteger(attachment.size) || attachment.size <= 0
        || typeof attachment.sha256 !== "string" || !/^[0-9a-f]{64}$/i.test(attachment.sha256)) {
        fail(code, `Export task ${task.id} has malformed attachment metadata`);
      }
    }
  }
}

function validateExport(root, label) {
  const code = label === "base" ? "invalid-baseline" : "invalid-browser";
  if (!isPlainObject(root)) fail(code, `The ${label} export must be a JSON object`);
  if (root.format !== "lists") fail(code, `The ${label} export format must be "lists"`);
  if (root.version !== 1) fail(code, `The ${label} export version must be 1`);
  if (!Array.isArray(root.lists)) fail(code, `The ${label} export lists must be an array`);
  if (!Array.isArray(root.tasks)) fail(code, `The ${label} export tasks must be an array`);
  const listsById = new Map();
  for (const list of root.lists) {
    validateList(list, code);
    if (listsById.has(list.id)) fail(code, `Duplicate list id ${list.id}`);
    listsById.set(list.id, list);
  }
  const tasksById = new Map();
  for (const task of root.tasks) {
    if (isPlainObject(task) && typeof task.id === "string" && task.id && tasksById.has(task.id)) {
      fail(code, `Duplicate task id ${task.id}`);
    }
    validateTask(task, code, listsById);
    tasksById.set(task.id, task);
  }
  for (const task of root.tasks) {
    let parent = task.parent;
    const seen = new Set([task.id]);
    while (parent !== undefined && parent !== null) {
      if (seen.has(parent)) fail(code, `Export task ${task.id} parent creates a cycle`);
      if (!tasksById.has(parent)) fail(code, `Export task ${task.id} parent must refer to another task in the file`);
      seen.add(parent);
      parent = tasksById.get(parent).parent;
    }
  }
  return { root, listsById, tasksById };
}

function validateInventory(inventory) {
  if (!(inventory?.registers instanceof Map) || inventory.strict !== true || inventory.complete !== true
    || (inventory.vault?.format !== 2 && inventory.vault?.format !== 4)
    || typeof inventory.vault.id !== "string" || !inventory.vault.id) {
    fail("invalid-inventory", "A complete, strict format-2 or format-4 WebDAV inventory is required");
  }
}

function titleValue(task) {
  return typeof task.title === "string" ? task.title.trim() : "";
}

function notesValue(task) {
  return normalizeNotes(typeof task.notes === "string" ? task.notes : "");
}

function taskFieldValue(task, field) {
  switch (field) {
    case "parent": return task.parent ?? null;
    case "start":
    case "due":
    case "remind":
    case "done": return task[field] ?? null;
    case "priority": return task.priority === undefined || task.priority === null ? "none" : task.priority;
    case "tags": return Array.isArray(task.tags) ? task.tags.slice() : [];
    case "repeat": return task.repeat === undefined ? null : cloneJson(task.repeat);
    case "wontDo":
    case "project": return task[field] === true;
    case "attachments": return Array.isArray(task.attachments) ? cloneJson(task.attachments) : [];
    case "list": return task.list;
    default: return cloneJson(task[field]);
  }
}

function nativeFieldValue(task, field) {
  if (!task) return undefined;
  switch (field) {
    case "list": return task.listRemoteId;
    case "parent": return task.relations.parentRemoteId;
    case "start":
    case "due":
    case "remind": return task.readOnly[field];
    case "priority": return task.readOnly.priority;
    case "tags": return task.readOnly.tags.slice();
    case "repeat": return task.registers.repeat ? cloneJson(task.registers.repeat.value) : null;
    case "done": return task.readOnly.done;
    case "wontDo": return task.readOnly.wontDo;
    case "project": return task.readOnly.project;
    case "attachments": return task.relations.attachmentRemoteIds.slice();
    default: return task.registers[field] ? cloneJson(task.registers[field].value) : null;
  }
}

function collectUsedIds(registers) {
  const entityIds = new Set();
  const taskIds = new Set();
  const references = new Set();
  for (const register of registers.values()) {
    entityIds.add(register.id);
    if (register.kind === "task") taskIds.add(register.id);
    if (REFERENCE_IGNORED_FIELDS.has(register.field)) continue;
    const scan = [register.value];
    while (scan.length) {
      const value = scan.pop();
      if (typeof value === "string") references.add(value);
      else if (value !== null && typeof value === "object") {
        for (const [key, item] of Object.entries(value)) {
          if (UUID_V4_RE.test(key)) references.add(key); // Includes undo.subtasks keys.
          scan.push(item);
        }
      }
    }
  }
  return { taskIds, has: id => entityIds.has(id) || references.has(id) };
}

function isExactSimpleNative(task, browserTitle, browserNotes, listId) {
  if (!task || task.listRemoteId !== listId) return false;
  const relations = task.relations;
  if (relations.parentRemoteId !== null || relations.descendantRemoteIds.length > 0
    || relations.project || relations.deleted || relations.purged || relations.repeat
    || relations.logOfRemoteId !== null || relations.logRecordRemoteIds.length > 0
    || relations.attachmentRemoteIds.length > 0) return false;
  const readOnly = task.readOnly;
  if (readOnly.start !== null || readOnly.due !== null || readOnly.remind !== null
    || readOnly.priority !== "none" || readOnly.tags.length > 0 || readOnly.done !== null
    || readOnly.wontDo !== false || readOnly.project !== false) return false;
  const registers = task.registers;
  if (!registers.list || registers.list.value !== listId) return false;
  if (!registers.pos || typeof registers.pos.value !== "string" || !registers.pos.value) return false;
  if (!registers.title || typeof registers.title.value !== "string"
    || registers.title.value !== browserTitle) return false;
  if (registers.notes) {
    if (typeof registers.notes.value !== "string" || registers.notes.value !== browserNotes) return false;
  } else if (browserNotes !== "") {
    return false;
  }
  for (const [field, register] of Object.entries(registers)) {
    if (field === "list" || field === "pos" || field === "title" || field === "notes") continue;
    if (field === "deleted" && register.value === false) continue;
    if (field === "priority" && register.value === 0) continue;
    if (field === "project" && register.value === false) continue;
    if (["repeat", "wont", "start", "due", "remind", "done"].includes(field)
      && register.value === null) continue;
    if (field.startsWith("tag:") && register.value === false) continue;
    return false;
  }
  return true;
}

function inspectNewTask(task, listId) {
  const reasons = [];
  if (LONE_SURROGATE.test(task.title) || LONE_SURROGATE.test(task.notes ?? "")) reasons.push("invalid-unicode");
  if (task.list !== listId) reasons.push("list");
  if (task.parent !== undefined && task.parent !== null) reasons.push("parent");
  if (task.done !== undefined && task.done !== null) reasons.push("done");
  if (task.wontDo !== undefined && task.wontDo !== false) reasons.push("wontDo");
  if (task.project !== undefined && task.project !== false) reasons.push("project");
  if (task.tags !== undefined && (!Array.isArray(task.tags) || task.tags.length > 0)) reasons.push("tags");
  if (task.start !== undefined && task.start !== null) reasons.push("start");
  if (task.due !== undefined && task.due !== null) reasons.push("due");
  if (task.remind !== undefined && task.remind !== null) reasons.push("remind");
  if (task.priority !== undefined && task.priority !== null && task.priority !== "none") {
    reasons.push("priority");
  }
  if (task.repeat !== undefined && task.repeat !== null) reasons.push("repeat");
  if (task.attachments !== undefined && (!Array.isArray(task.attachments) || task.attachments.length > 0)) {
    reasons.push("attachments");
  }
  for (const field of Object.keys(task)) {
    if (!TASK_KEYS.has(field) && !IGNORED_TASK_FIELDS.has(field)) reasons.push(field);
  }
  reasons.sort(compare);
  return {
    reasons,
    title: titleValue(task),
    notes: notesValue(task),
  };
}

/**
 * Pure three-way preview from baseline, browser export and native inventory.
 * Returns deterministic rows; only `update` and `create` rows have changes.
 */
export function previewReturn(options) {
  if (!isPlainObject(options)) fail("invalid-options", "Options must be a plain object");
  for (const key of Object.keys(options)) {
    if (!["base", "browser", "inventory", "listId"].includes(key)) {
      fail("invalid-options", `Unsupported preview option: ${key}`);
    }
  }
  const { base, browser, inventory, listId } = options;
  validateInventory(inventory);
  const baseInfo = validateExport(base, "base");
  const browserInfo = validateExport(browser, "browser");
  if (typeof listId !== "string" || !listId || listId.includes("\u0000")) {
    fail("invalid-list-id", "A non-empty native list id is required");
  }
  if (baseInfo.root.lists.length === 0) {
    fail("empty-baseline", "The baseline export contains no lists");
  }
  if (listId === "inbox") {
    fail("inbox-not-bindable", "The implicit inbox is not a returned native list");
  }
  if (!baseInfo.listsById.has(listId)) {
    fail("baseline-list-missing", `The selected list ${listId} is absent from the baseline`);
  }
  if (!browserInfo.listsById.has(listId)) {
    fail("browser-list-missing", `The selected list ${listId} is absent from the browser export`);
  }

  let projection;
  try {
    projection = projectWebdavList(inventory.registers, { listId });
  } catch (error) {
    if (error instanceof WebdavMapError) {
      throw new BrowserReturnError(error.code, error.message, {
        field: error.field, reasons: error.reasons,
      });
    }
    throw error;
  }
  const nativeTasks = new Map(projection.tasks.map((task) => [task.remoteId, task]));
  const nativeSkipped = new Map(projection.skipped.map((task) => [task.remoteId, task]));
  const usedIds = collectUsedIds(inventory.registers);

  const existingRows = [];
  const browserOrder = browserInfo.root.tasks.map((task) => task.id);
  const existingIds = new Set();
  for (const task of baseInfo.root.tasks) {
    if (task.list === listId) existingIds.add(task.id);
  }
  for (const task of browserInfo.root.tasks) {
    if (task.list === listId && baseInfo.tasksById.has(task.id)) existingIds.add(task.id);
  }

  for (const id of [...existingIds].sort(compare)) {
    const baseTask = baseInfo.tasksById.get(id);
    const browserTask = browserInfo.tasksById.get(id);
    if (!browserTask) {
      existingRows.push({
        key: `skipped:${id}`, kind: "skipped", taskId: id,
        reason: "deleted-in-browser",
      });
      continue;
    }
    if (browserTask.list !== listId || baseTask.list !== listId) {
      existingRows.push({
        key: `skipped:${id}`, kind: "skipped", taskId: id, reason: "moved",
      });
      continue;
    }

    const baseTitle = titleValue(baseTask);
    const browserTitle = titleValue(browserTask);
    const baseNotes = notesValue(baseTask);
    const browserNotes = notesValue(browserTask);
    const titleChanged = browserTitle !== baseTitle;
    const missingNotes = baseTask.notes === undefined || browserTask.notes === undefined;
    const notesChanged = browserNotes !== baseNotes || (missingNotes && baseTask.notes !== browserTask.notes);

    const unsupportedFields = [];
    const allFields = new Set([
      ...Object.keys(baseTask), ...Object.keys(browserTask),
    ]);
    for (const field of [...allFields].sort(compare)) {
      if (field === "title" || field === "notes" || IGNORED_TASK_FIELDS.has(field)) continue;
      const before = taskFieldValue(baseTask, field);
      const after = taskFieldValue(browserTask, field);
      if (canonicalJson(before) !== canonicalJson(after)) {
        unsupportedFields.push({ field, base: before, browser: after });
      }
    }
    if (!titleChanged && !notesChanged && unsupportedFields.length === 0) continue;

    const nativeTask = nativeTasks.get(id);
    if (!nativeTask) {
      let reason = "missing";
      if (nativeSkipped.has(id)) {
        reason = `ineligible:${nativeSkipped.get(id).reasons.join("+")}`;
      } else if (usedIds.taskIds.has(id)) {
        reason = "moved";
      }
      existingRows.push({
        key: `skipped:${id}`, kind: "skipped", taskId: id, reason,
      });
      continue;
    }

    for (const [field, base, browser, native, baseRaw, nativeRaw] of [
      ["title", baseTitle, browserTitle, titleValue(nativeTask), baseTask.title, nativeTask.title],
      ["notes", baseNotes, browserNotes, notesValue(nativeTask), baseTask.notes ?? "", nativeTask.registers.notes?.value ?? ""],
    ]) {
      const reason = field === "notes" && missingNotes && notesChanged ? "missing-notes"
        : LONE_SURROGATE.test(browser) ? "invalid-unicode" : null;
      if (reason) {
        existingRows.push({ key: `skipped:${id}:${field}`, kind: "skipped", taskId: id, field, reason });
        continue;
      }
      if (browser === base) continue;
      const kind = browser === native ? "already" : nativeRaw === baseRaw ? "update" : "conflict";
      const detail = kind === "update" ? { changes: [{ e: "task", id, f: field, v: browser }] }
        : { reason: kind === "already" ? "already-equal" : "both-changed" };
      existingRows.push({ key: `${kind}:${id}:${field}`, kind, taskId: id, field, base: baseRaw, browser, native: nativeRaw, ...detail });
    }
    for (const entry of unsupportedFields) {
      const skipped = {
        key: `skipped:${id}:${entry.field}`, kind: "skipped", taskId: id,
        field: entry.field, base: entry.base, browser: entry.browser,
        reason: "unsupported-field",
      };
      const nativeValue = nativeFieldValue(nativeTask, entry.field);
      if (nativeValue !== undefined) skipped.native = nativeValue;
      existingRows.push(skipped);
    }
  }
  existingRows.sort((left, right) => compare(left.taskId, right.taskId) || compare(left.key, right.key));

  const newRows = [];
  const browserParents = new Set(browserInfo.root.tasks.map(task => task.parent));
  let nextLastPos = projection.lastTopLevelPos;
  for (const id of browserOrder) {
    if (baseInfo.tasksById.has(id)) continue;
    const browserTask = browserInfo.tasksById.get(id);
    if (browserTask.list !== listId) continue;
    if (!UUID_V4_RE.test(id)) {
      newRows.push({
        key: `skipped:${id}`, kind: "skipped", taskId: id, reason: "invalid-id",
      });
      continue;
    }
    const inspected = inspectNewTask(browserTask, listId);
    if (browserParents.has(id)) inspected.reasons.push("children");
    if (inspected.reasons.length > 0) {
      newRows.push({
        key: `skipped:${id}`, kind: "skipped", taskId: id,
        reason: `ineligible-new-task:${inspected.reasons.join("+")}`,
      });
      continue;
    }
    const nativeTask = nativeTasks.get(id);
    if (usedIds.has(id)) {
      if (nativeTask && isExactSimpleNative(nativeTask, inspected.title, inspected.notes, listId)) {
        newRows.push({
          key: `already:${id}`, kind: "already", taskId: id, reason: "already-returned",
        });
      } else {
        newRows.push({
          key: `skipped:${id}`, kind: "skipped", taskId: id, reason: "id-in-use",
        });
      }
      continue;
    }
    if (!/^[0-9A-Za-z]*$/.test(nextLastPos)) {
      newRows.push({ key: `skipped:${id}`, kind: "skipped", taskId: id, reason: "invalid-native-position" });
      continue;
    }
    const pos = nextPosition(nextLastPos);
    nextLastPos = pos;
    const changes = [
      { e: "task", id, f: "list", v: listId },
      { e: "task", id, f: "pos", v: pos },
      { e: "task", id, f: "title", v: inspected.title },
    ];
    if (inspected.notes !== "") changes.push({ e: "task", id, f: "notes", v: inspected.notes });
    newRows.push({
      key: `create:${id}`, kind: "create", taskId: id, changes,
    });
  }

  return { rows: [...existingRows, ...newRows] };
}

function validatePlannedChange(change, row, seen) {
  if (!isPlainObject(change)) fail("invalid-preview", "Planned change must be an object");
  const keys = Object.keys(change).sort();
  if (keys.length !== 4 || keys[0] !== "e" || keys[1] !== "f"
    || keys[2] !== "id" || keys[3] !== "v") {
    fail("invalid-preview", "Planned change must contain only e, id, f and v without stamps");
  }
  if (change.e !== "task" || typeof change.id !== "string" || change.id !== row.taskId) {
    fail("invalid-preview", "Planned change must be a task register for its row task id");
  }
  const allowed = row.kind === "create"
    ? new Set(["list", "pos", "title", "notes"])
    : new Set(["title", "notes"]);
  if (typeof change.f !== "string" || !allowed.has(change.f)) {
    fail("invalid-preview", `Field ${change.f} is not allowlisted for ${row.kind}`);
  }
  if (change.f === "title") {
    if (typeof change.v !== "string" || !change.v || change.v !== change.v.trim()) {
      fail("invalid-preview", "Planned title must be a non-empty trimmed string");
    }
  } else if (change.f === "notes") {
    if (typeof change.v !== "string" || change.v !== normalizeNotes(change.v)) {
      fail("invalid-preview", "Planned notes must be normalized text");
    }
  } else if (change.f === "list") {
    if (typeof change.v !== "string" || !change.v) {
      fail("invalid-preview", "Planned list id must be a non-empty string");
    }
  } else if (change.f === "pos") {
    if (typeof change.v !== "string" || !change.v) {
      fail("invalid-preview", "Planned position must be a non-empty ordering key");
    }
  }
  const registerKey = `task\0${change.id}\0${change.f}`;
  if (seen.has(registerKey)) {
    fail("invalid-preview", `Duplicate planned register ${change.id}/${change.f}`);
  }
  seen.add(registerKey);
}

/** Exact allowlisted register changes for selected update/create rows. */
export function planReturn(preview, selectedKeys) {
  if (!isPlainObject(preview) || !Array.isArray(preview.rows)) {
    fail("invalid-preview", "A preview returned by previewReturn is required");
  }
  const rowsByKey = new Map();
  for (const row of preview.rows) {
    if (!isPlainObject(row) || typeof row.key !== "string" || !row.key
      || typeof row.kind !== "string" || typeof row.taskId !== "string" || !row.taskId) {
      fail("invalid-preview", "Preview row has malformed key, kind or task id");
    }
    if (rowsByKey.has(row.key)) fail("invalid-preview", `Duplicate preview row key ${row.key}`);
    rowsByKey.set(row.key, row);
  }
  if (!Array.isArray(selectedKeys)) {
    fail("invalid-selection", "selectedKeys must be an array of preview row keys");
  }
  const selected = new Set();
  for (const key of selectedKeys) {
    if (typeof key !== "string" || !key) {
      fail("invalid-selection", "Each selected key must be a non-empty string");
    }
    if (selected.has(key)) {
      fail("duplicate-selection", `Selection key ${key} is duplicated`);
    }
    selected.add(key);
    const row = rowsByKey.get(key);
    if (!row) fail("invalid-selection", `Unknown selection key ${key}`);
    if (row.kind !== "update" && row.kind !== "create") {
      fail("not-selectable", `Row ${key} of kind ${row.kind} is not selectable`);
    }
    if (!Array.isArray(row.changes) || row.changes.length === 0) {
      fail("invalid-preview", `Selectable row ${key} has no changes`);
    }
  }
  const changes = [];
  const seen = new Set();
  for (const row of preview.rows) {
    if (!selected.has(row.key)) continue;
    for (const change of row.changes) {
      validatePlannedChange(change, row, seen);
      changes.push({ e: change.e, id: change.id, f: change.f, v: cloneJson(change.v) });
    }
  }
  return { changes };
}
