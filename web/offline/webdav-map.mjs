// Pure native Lists format-2 register projection for the manual WebDAV write slice.
// No network, storage, UI, clocks or side effects. Input is the raw register Map
// returned by webdav-read.mjs: key `${kind}\0${id}\0${field}` and value
// {kind, id, field, value, stamp}. The input Map and its registers are never
// mutated, and the projection keeps every source register and stamp intact.
// A source kind, id or field containing U+0000 is rejected by the reader so
// that the delimiter key cannot collapse two distinct native registers.
//
// One explicitly selected existing native list is projected to a read-only view:
// eligible existing simple active tasks expose editable title/notes plus safe
// read-only dates/completion/settings; every other candidate is returned in
// `skipped` with explicit relation details and rejection reasons. Only changed
// title/notes registers may be planned for writing.

export class WebdavMapError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "WebdavMapError";
    this.code = code;
    this.field = details.field ?? null;
    this.reasons = details.reasons ?? null;
  }
}

const fail = (code, message, details) => {
  throw new WebdavMapError(code, message, details);
};

const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const PRIORITIES = ["none", "low", "medium", "high"];
const SORTS = new Set(["manual", "due", "priority", "title", "start"]);
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MINUTE_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/;
const UTF8 = new TextEncoder();

/** Browser-normalized notes text: CRLF and bare CR become LF. No trimming. */
export function normalizeNotes(value) {
  if (typeof value !== "string") throw new TypeError("notes must be a string");
  return value.replace(/\r\n?/g, "\n");
}

function cloneJson(value) {
  if (Array.isArray(value)) return value.map(cloneJson);
  if (isPlainObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, cloneJson(item)]));
  }
  return value;
}

function copyRegister(register) {
  if (!register) return null;
  return {
    kind: register.kind,
    id: register.id,
    field: register.field,
    value: cloneJson(register.value),
    stamp: register.stamp,
  };
}

function registerFieldMap(fields) {
  return Object.fromEntries([...fields.entries()]
    .sort(([left], [right]) => compare(left, right))
    .map(([field, register]) => [field, copyRegister(register)]));
}

function isLeapYear(year) {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

function validYmd(year, month, day) {
  const days = [31, isLeapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return year >= 1 && year <= 9999 && month >= 1 && month <= 12
    && day >= 1 && day <= days[month - 1];
}

function validMoment(value) {
  if (typeof value !== "string") return false;
  const date = DATE_RE.exec(value);
  if (date) return validYmd(Number(date[1]), Number(date[2]), Number(date[3]));
  const minute = MINUTE_RE.exec(value);
  if (!minute) return false;
  const [year, month, day, hour, mins] = minute.slice(1).map(Number);
  return validYmd(year, month, day) && hour >= 0 && hour <= 23 && mins >= 0 && mins <= 59;
}

function tagNameOk(field, name) {
  return Boolean(name) && UTF8.encode(field).byteLength <= 200;
}

function indexRegisters(registers) {
  if (!(registers instanceof Map)) {
    fail("invalid-registers", "WebDAV projection requires the register Map from webdav-read");
  }
  const byKind = new Map();
  let maxStamp = null;
  for (const [key, register] of registers) {
    if (typeof key !== "string" || !isPlainObject(register)) {
      fail("invalid-registers", "Each register entry must be a Map string key and register object");
    }
    const { kind, id, field, stamp } = register;
    if (typeof kind !== "string" || !kind || typeof id !== "string" || !id
      || typeof field !== "string" || !field || typeof stamp !== "string" || !stamp
      || !hasOwn(register, "value")) {
      fail("invalid-registers", "Register has missing or malformed kind, id, field, value or stamp");
    }
    if (key !== `${kind}\u0000${id}\u0000${field}`) {
      fail("invalid-registers", "Register Map key does not match its kind, id and field");
    }
    let ids = byKind.get(kind);
    if (!ids) { ids = new Map(); byKind.set(kind, ids); }
    let fields = ids.get(id);
    if (!fields) { fields = new Map(); ids.set(id, fields); }
    if (fields.has(field)) {
      fail("invalid-registers", "Duplicate register for one kind, id and field");
    }
    fields.set(field, register);
    if (maxStamp === null || stamp > maxStamp) maxStamp = stamp;
  }
  return { byKind, maxStamp };
}

function fieldsOf(index, kind, id) {
  return index.byKind.get(kind)?.get(id) ?? new Map();
}

function parseBool(fields, field, reasons, label = field) {
  const register = fields.get(field);
  if (!register) return false;
  if (typeof register.value !== "boolean") {
    reasons.add(`malformed:${label}`);
    return false;
  }
  return register.value;
}

function parseMoment(fields, field, reasons) {
  const register = fields.get(field);
  if (!register || register.value === null || register.value === "") return null;
  if (typeof register.value !== "string" || !validMoment(register.value)) {
    reasons.add(`malformed:${field}`);
    return null;
  }
  return register.value;
}

function parsePriority(fields, reasons) {
  const register = fields.get("priority");
  if (!register) return "none";
  if (!Number.isInteger(register.value) || register.value < 0 || register.value > 3) {
    reasons.add("malformed:priority");
    return null;
  }
  return PRIORITIES[register.value];
}

function parseTags(fields, reasons) {
  const tags = [];
  for (const [field, register] of [...fields.entries()].sort(([a], [b]) => compare(a, b))) {
    if (!field.startsWith("tag:")) continue;
    if (register.value === false) continue;
    if (register.value !== true || !tagNameOk(field, field.slice(4))) {
      reasons.add("malformed:tag");
      continue;
    }
    tags.push(field.slice(4));
  }
  return tags.sort(compare);
}

function projectList(index, listId) {
  if (typeof listId !== "string" || !listId || listId.includes("\u0000")) {
    fail("invalid-list-id", "A non-empty native list remote id is required");
  }
  if (listId === "inbox") {
    fail("inbox-not-bindable", "The implicit inbox is not a bindable native list");
  }
  const fields = fieldsOf(index, "list", listId);
  if (!fields.size) fail("list-not-found", `Native list ${listId} does not exist in the register inventory`);

  const bad = (field, expected) => fail("malformed-list",
    `Native list ${listId} field ${field} must be ${expected}`, { field });
  const text = (field, fallback) => {
    const register = fields.get(field);
    if (!register) return fallback;
    if (typeof register.value !== "string") bad(field, "a string");
    return register.value;
  };
  const bool = (field) => {
    const register = fields.get(field);
    if (!register) return false;
    if (typeof register.value !== "boolean") bad(field, "a boolean");
    return register.value;
  };
  const nameRegister = fields.get("name");
  if (!nameRegister || typeof nameRegister.value !== "string" || !nameRegister.value.trim()) {
    bad("name", "a non-empty string");
  }
  if (bool("deleted")) fail("list-deleted", `Native list ${listId} is deleted`);
  if (fields.has("pos") && typeof fields.get("pos").value !== "string") bad("pos", "a string");
  const color = text("color", "");
  const icon = text("icon", "");
  const sort = text("sort", "manual");
  if (!SORTS.has(sort)) bad("sort", "manual, due, priority, title or start");
  const showDone = bool("show_done");
  const defaultPriorityRegister = fields.get("default_priority");
  let defaultPriority = "none";
  if (defaultPriorityRegister) {
    if (!Number.isInteger(defaultPriorityRegister.value)
      || defaultPriorityRegister.value < 0 || defaultPriorityRegister.value > 3) {
      bad("default_priority", "an integer from 0 to 3");
    }
    defaultPriority = PRIORITIES[defaultPriorityRegister.value];
  }
  const defaultDueToday = bool("default_due");
  const archived = bool("archived");
  return {
    remoteId: listId,
    name: nameRegister.value,
    // Read-only native list settings. Defaults match native materialization when
    // a register is absent; malformed present values above are rejected, not lost.
    settings: {
      color,
      icon,
      sort,
      showDone,
      defaultPriority,
      defaultDueToday,
      archived,
    },
    registers: registerFieldMap(fields),
  };
}

function buildRelations(index, taskFieldsById) {
  const ids = [...taskFieldsById.keys()].sort(compare);
  const idSet = new Set(ids);
  const liveLists = new Set(["inbox"]);
  for (const [listId, fields] of index.byKind.get("list") ?? new Map()) {
    const deleted = fields.get("deleted");
    if (!(deleted && deleted.value === true)) liveLists.add(listId);
  }

  const attachmentsByTask = new Map();
  for (const [attachmentId, fields] of index.byKind.get("attachment") ?? new Map()) {
    const task = fields.get("task");
    if (task && typeof task.value === "string" && task.value) {
      const list = attachmentsByTask.get(task.value) ?? [];
      list.push(attachmentId);
      attachmentsByTask.set(task.value, list);
    }
  }
  for (const list of attachmentsByTask.values()) list.sort(compare);

  const rawParent = new Map();
  const parentStamp = new Map();
  const rawLogOf = new Map();
  const gone = new Map();
  const resolved = new Map();
  const parentMap = new Map();

  for (const id of ids) {
    const fields = taskFieldsById.get(id);
    const parent = fields.get("parent");
    const parentId = parent && typeof parent.value === "string" && parent.value ? parent.value : null;
    rawParent.set(id, parentId);
    parentStamp.set(id, parent?.stamp ?? "");
    if (parentId && parentId !== id && idSet.has(parentId)) parentMap.set(id, parentId);
    const logOf = fields.get("log_of");
    rawLogOf.set(id, logOf && typeof logOf.value === "string" && logOf.value ? logOf.value : null);
    gone.set(id, fields.get("deleted")?.value === true || fields.get("purged")?.value === true);
  }

  // Break concurrent-parent cycles deterministically like native rebuild_tree.
  const settled = new Set();
  for (const start of ids) {
    const path = [];
    const onPath = new Set();
    let current = start;
    for (;;) {
      if (settled.has(current)) break;
      if (onPath.has(current)) {
        const from = path.indexOf(current);
        let cut = path[from];
        for (const candidate of path.slice(from)) {
          const candidateStamp = parentStamp.get(candidate) ?? "";
          const cutStamp = parentStamp.get(cut) ?? "";
          if (candidateStamp > cutStamp
            || (candidateStamp === cutStamp && candidate > cut)) cut = candidate;
        }
        parentMap.delete(cut);
        break;
      }
      onPath.add(current);
      path.push(current);
      if (!parentMap.has(current)) break;
      current = parentMap.get(current);
    }
    for (const visited of path) settled.add(visited);
  }

  // Resolve effective list and effective deletion upward from topmost ancestors.
  for (const id of ids) {
    if (resolved.has(id)) continue;
    const chain = [];
    let current = id;
    let result;
    for (;;) {
      if (resolved.has(current)) { result = resolved.get(current); break; }
      chain.push(current);
      const parent = parentMap.get(current);
      if (parent === undefined) {
        const fields = taskFieldsById.get(current);
        const list = fields.get("list");
        const listId = list && typeof list.value === "string" && list.value && liveLists.has(list.value)
          ? list.value : "inbox";
        result = { list: listId, deleted: gone.get(current) === true };
        resolved.set(current, result);
        chain.pop();
        break;
      }
      current = parent;
    }
    for (let index = chain.length - 1; index >= 0; index -= 1) {
      const node = chain[index];
      result = { list: result.list, deleted: result.deleted || gone.get(node) === true };
      resolved.set(node, result);
    }
  }

  const childrenByParent = new Map();
  const logRecordsByTask = new Map();
  for (const id of ids) {
    const parentId = rawParent.get(id);
    if (parentId && parentId !== id && idSet.has(parentId)) {
      const children = childrenByParent.get(parentId) ?? [];
      children.push(id);
      childrenByParent.set(parentId, children);
    }
    const effectiveParent = parentMap.get(id);
    if (effectiveParent) {
      const children = childrenByParent.get(effectiveParent) ?? [];
      if (!children.includes(id)) children.push(id);
      childrenByParent.set(effectiveParent, children);
    }
    const logOf = rawLogOf.get(id);
    if (logOf) {
      const records = logRecordsByTask.get(logOf) ?? [];
      records.push(id);
      logRecordsByTask.set(logOf, records);
    }
  }
  for (const list of childrenByParent.values()) list.sort(compare);
  for (const list of logRecordsByTask.values()) list.sort(compare);

  const descendantsOf = (id) => {
    const seen = new Set();
    const stack = [...(childrenByParent.get(id) ?? [])];
    while (stack.length) {
      const next = stack.pop();
      if (seen.has(next)) continue;
      seen.add(next);
      for (const child of childrenByParent.get(next) ?? []) stack.push(child);
    }
    seen.delete(id);
    return [...seen].sort(compare);
  };

  const relations = new Map();
  for (const id of ids) {
    const fields = taskFieldsById.get(id);
    const repeat = fields.get("repeat");
    const effective = resolved.get(id);
    relations.set(id, {
      effectiveListRemoteId: effective.list,
      effectiveDeleted: effective.deleted,
      parentRemoteId: rawParent.get(id),
      descendantRemoteIds: descendantsOf(id),
      project: fields.get("project")?.value === true,
      deleted: fields.get("deleted")?.value === true,
      purged: fields.get("purged")?.value === true,
      repeat: Boolean(repeat && repeat.value !== null),
      logOfRemoteId: rawLogOf.get(id),
      logRecordRemoteIds: logRecordsByTask.get(id) ?? [],
      attachmentRemoteIds: attachmentsByTask.get(id) ?? [],
    });
  }
  return { relations, parentMap };
}

function projectTask(remoteId, fields, relations, listId) {
  const reasons = new Set();
  const parentRegister = fields.get("parent");
  if (parentRegister && parentRegister.value !== null && parentRegister.value !== "") {
    reasons.add("linkage");
    if (typeof parentRegister.value !== "string") reasons.add("malformed:parent");
  }
  if (relations.descendantRemoteIds.length) reasons.add("descendants");

  const project = parseBool(fields, "project", reasons);
  if (project) reasons.add("project");
  const deleted = parseBool(fields, "deleted", reasons);
  if (deleted) reasons.add("deleted");
  const purged = parseBool(fields, "purged", reasons);
  if (purged) reasons.add("purged");
  if (relations.effectiveDeleted && !deleted && !purged) reasons.add("ancestor-deleted");

  const repeatRegister = fields.get("repeat");
  if (repeatRegister && repeatRegister.value !== null) {
    reasons.add("repeat");
    if (!isPlainObject(repeatRegister.value)) reasons.add("malformed:repeat");
  }
  const logOfRegister = fields.get("log_of");
  if (logOfRegister && logOfRegister.value !== null && logOfRegister.value !== "") {
    reasons.add("log_of");
    if (typeof logOfRegister.value !== "string") reasons.add("malformed:log_of");
  }
  if (relations.logRecordRemoteIds.length) reasons.add("log_records");
  if (relations.attachmentRemoteIds.length) reasons.add("attachments");

  const titleRegister = fields.get("title");
  let title = null;
  if (!titleRegister || typeof titleRegister.value !== "string" || !titleRegister.value.trim()) {
    reasons.add("malformed:title");
  } else {
    title = titleRegister.value;
  }
  const notesRegister = fields.get("notes");
  let notes = null;
  if (!notesRegister) notes = "";
  else if (typeof notesRegister.value !== "string") reasons.add("malformed:notes");
  else notes = normalizeNotes(notesRegister.value);

  if (fields.has("list") && typeof fields.get("list").value !== "string") reasons.add("malformed:list");
  if (fields.has("pos") && typeof fields.get("pos").value !== "string") reasons.add("malformed:pos");

  const start = parseMoment(fields, "start", reasons);
  const due = parseMoment(fields, "due", reasons);
  const remind = parseMoment(fields, "remind", reasons);
  const done = parseMoment(fields, "done", reasons);
  const wontRegister = fields.get("wont");
  let wont = null;
  if (wontRegister && wontRegister.value !== null && wontRegister.value !== "") {
    if (typeof wontRegister.value !== "string" || !validMoment(wontRegister.value)) {
      reasons.add("malformed:wont");
    } else {
      wont = wontRegister.value;
    }
  }
  let wontDo = false;
  if (done !== null && wont !== null) {
    if (done === wont) wontDo = true;
    else reasons.add("malformed:completion");
  } else if (done === null && wont !== null) {
    reasons.add("malformed:completion");
  }
  const priority = parsePriority(fields, reasons);
  const tags = parseTags(fields, reasons);

  const base = {
    remoteId,
    title,
    relations: cloneJson(relations),
    registers: registerFieldMap(fields),
  };
  if (reasons.size) {
    return {
      eligible: false,
      skipped: {
        ...base,
        eligible: false,
        reasons: [...reasons].sort(compare),
      },
    };
  }
  return {
    eligible: true,
    task: {
      ...base,
      listRemoteId: listId,
      notes,
      eligible: true,
      reasons: [],
      readOnly: {
        start,
        due,
        remind,
        priority,
        tags,
        done,
        wontDo,
        project: false,
      },
    },
  };
}

/**
 * Project one explicitly selected existing native list and its tasks.
 * Returns only eligible simple active tasks in `tasks`; candidate tasks that
 * cannot be safely edited are listed in `skipped` with reasons and relations.
 */
export function projectWebdavList(registers, options) {
  if (!isPlainObject(options)) fail("invalid-options", "Options must be a plain object with listId");
  for (const key of Object.keys(options)) {
    if (key !== "listId") fail("invalid-options", `Unsupported projection option: ${key}`);
  }
  const index = indexRegisters(registers);
  const listId = options.listId;
  const list = projectList(index, listId);
  const taskFieldsById = index.byKind.get("task") ?? new Map();
  const { relations, parentMap } = buildRelations(index, taskFieldsById);
  const tasks = [];
  const skipped = [];
  let lastTopLevelPos = "";
  for (const [remoteId, fields] of taskFieldsById) {
    const relation = relations.get(remoteId);
    if (relation.effectiveListRemoteId !== listId) continue;
    const pos = fields.get("pos")?.value;
    if (!parentMap.has(remoteId) && typeof pos === "string" && pos > lastTopLevelPos) lastTopLevelPos = pos;
    const projected = projectTask(remoteId, fields, relation, listId);
    if (projected.eligible) tasks.push(projected.task);
    else skipped.push(projected.skipped);
  }
  const position = (task) => {
    const pos = task.registers.pos?.value;
    return typeof pos === "string" ? pos : "";
  };
  tasks.sort((a, b) => compare(position(a), position(b)) || compare(a.remoteId, b.remoteId));
  skipped.sort((a, b) => compare(a.remoteId, b.remoteId));
  return {
    list,
    tasks,
    skipped,
    lastTopLevelPos,
    maxStamp: index.maxStamp,
  };
}

/**
 * Validate a title/notes edit on an eligible projected task and return only the
 * changed fields. No stamps are created here; future IDB bindings attach a new
 * HLC stamp and write only these registers. Unsupported fields and ineligible
 * tasks are rejected.
 */
export function planWebdavTaskWrite(projection, remoteId, changes) {
  if (!isPlainObject(projection) || !isPlainObject(projection.list)
    || !Array.isArray(projection.tasks) || !Array.isArray(projection.skipped)) {
    fail("invalid-projection", "A projection returned by projectWebdavList is required");
  }
  if (typeof remoteId !== "string" || !remoteId) fail("invalid-task-id", "A remote task id is required");
  if (!isPlainObject(changes)) fail("invalid-changes", "Changes must be a plain object");
  for (const key of Object.keys(changes)) {
    if (key !== "title" && key !== "notes") {
      fail("unsupported-field", `Only title and notes may be written, not ${key}`, { field: key });
    }
  }
  const task = projection.tasks.find((candidate) => candidate.remoteId === remoteId);
  if (!task) {
    const skipped = projection.skipped.find((candidate) => candidate.remoteId === remoteId);
    if (skipped) {
      fail("ineligible-task", `Task ${remoteId} is not eligible for the WebDAV write slice`,
        { reasons: skipped.reasons });
    }
    fail("task-not-found", `Task ${remoteId} is not projected in the selected list`);
  }
  const planned = [];
  if (hasOwn(changes, "title")) {
    if (typeof changes.title !== "string") fail("invalid-title", "Task title must be a string", { field: "title" });
    const value = changes.title.trim();
    if (!value) fail("invalid-title", "Task title must not be blank", { field: "title" });
    if (value !== task.title.trim()) {
      planned.push({
        field: "title",
        value,
        previous: copyRegister(task.registers.title ?? null),
      });
    }
  }
  if (hasOwn(changes, "notes")) {
    if (typeof changes.notes !== "string") fail("invalid-notes", "Task notes must be a string", { field: "notes" });
    const value = normalizeNotes(changes.notes);
    if (value !== task.notes) {
      planned.push({
        field: "notes",
        value,
        previous: copyRegister(task.registers.notes ?? null),
      });
    }
  }
  return {
    remoteId,
    listRemoteId: task.listRemoteId,
    changed: planned.length > 0,
    changes: planned,
  };
}
