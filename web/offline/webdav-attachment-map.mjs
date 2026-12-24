// Read-only native attachment metadata projection for an explicitly selected
// list in a strict WebDAV inventory (`readWebdavInventory().registers`).
//
// No network, storage, UI, clocks or side effects. The input register Map and
// its registers are never mutated. Attachment descriptors are returned only
// when the native attachment fields and the associated task/list/hierarchy are
// valid and the task is live in native terms. This is metadata for an explicit
// download only: it does not change writable-task eligibility in webdav-map.mjs.
//
// Native semantics mirrored here:
// - registers: attachment fields are `task`, `name`, `mime`, `size`, `sha256`,
//   `deleted`; task/list/parent/deleted/purged/project fields follow db.rs.
// - sha256: exactly 64 lowercase hexadecimal characters (`db::is_sha256`).
// - size: positive safe integer (browser download metadata; WW5).
// - task tree: unknown/self parents count as none, concurrent-parent cycles are
//   cut at the greatest `(parent stamp, id)`, effective list and effective
//   deletion flow down from the topmost ancestor, deleted/purged subtrees are
//   hidden (S5, S25). A subtask (parent without `project`) has no attachments
//   (R10/R112), while a task of a project is a full task and may have them.
// - inbox is the implicit native list id; it can be selected for attachment
//   metadata without making it bindable for the write slice.

export class WebdavAttachmentMapError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "WebdavAttachmentMapError";
    this.code = code;
    this.field = details.field ?? null;
    this.reasons = details.reasons ?? null;
  }
}

const fail = (code, message, details) => {
  throw new WebdavAttachmentMapError(code, message, details);
};

const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const UTF8 = new TextEncoder();

function wellFormed(text) {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

const idOk = (value) => typeof value === "string" && value.length > 0
  && wellFormed(value) && !CONTROL_RE.test(value) && UTF8.encode(value).byteLength <= 200;

function indexRegisters(registers) {
  if (!(registers instanceof Map)) {
    fail("invalid-registers", "WebDAV attachment projection requires the register Map from webdav-read");
  }
  const byKind = new Map();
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
  }
  return { byKind };
}

function selectList(index, listId) {
  if (!idOk(listId)) {
    fail("invalid-list-id", "A non-empty native list remote id is required");
  }
  // Native always has the implicit inbox list row; it is selectable metadata,
  // not a bindable write-slice list.
  if (listId === "inbox") return { remoteId: "inbox" };
  const fields = index.byKind.get("list")?.get(listId);
  if (!fields || !fields.size) {
    fail("list-not-found", `Native list ${listId} does not exist in the register inventory`);
  }
  const bad = (field, expected) => fail("malformed-list",
    `Native list ${listId} field ${field} must be ${expected}`, { field });
  const name = fields.get("name");
  if (!name || typeof name.value !== "string" || !wellFormed(name.value) || !name.value.trim()) {
    bad("name", "a non-empty string");
  }
  const deleted = fields.get("deleted");
  if (deleted) {
    if (typeof deleted.value !== "boolean") bad("deleted", "a boolean");
    if (deleted.value) fail("list-deleted", `Native list ${listId} is deleted`);
  }
  return { remoteId: listId, name: name.value };
}

function taskStateMap(index) {
  const taskFieldsById = index.byKind.get("task") ?? new Map();
  const ids = [...taskFieldsById.keys()].sort(compare);
  const idSet = new Set(ids);
  const liveLists = new Set(["inbox"]);
  for (const [listId, fields] of index.byKind.get("list") ?? new Map()) {
    // Native materializes non-inbox list deletion with a strict boolean flag.
    if (fields.get("deleted")?.value !== true) liveLists.add(listId);
  }

  const nodes = new Map();
  const parentMap = new Map();
  const parentStamp = new Map();
  for (const id of ids) {
    const fields = taskFieldsById.get(id);
    const ownReasons = new Set();
    if (!idOk(id)) ownReasons.add("malformed:task:id");

    const listReg = fields.get("list");
    let listRaw = "inbox";
    if (listReg) {
      if (typeof listReg.value !== "string") {
        ownReasons.add("malformed:task:list");
      } else if (listReg.value) {
        listRaw = listReg.value;
        if (!idOk(listReg.value)) ownReasons.add("malformed:task:list");
      }
    }

    const parentReg = fields.get("parent");
    let parentRaw = null;
    if (parentReg && parentReg.value !== null && parentReg.value !== "") {
      if (typeof parentReg.value !== "string") {
        ownReasons.add("malformed:task:parent");
      } else {
        parentRaw = parentReg.value;
        if (!idOk(parentRaw)) ownReasons.add("malformed:task:parent");
      }
    }
    parentStamp.set(id, parentReg?.stamp ?? "");

    const deletedReg = fields.get("deleted");
    const rawDeleted = deletedReg?.value === true;
    if (deletedReg && typeof deletedReg.value !== "boolean") ownReasons.add("malformed:task:deleted");
    const purgedReg = fields.get("purged");
    const rawPurged = purgedReg?.value === true;
    if (purgedReg && typeof purgedReg.value !== "boolean") ownReasons.add("malformed:task:purged");
    const projectReg = fields.get("project");
    if (projectReg && typeof projectReg.value !== "boolean") ownReasons.add("malformed:task:project");
    const project = projectReg?.value === true;

    const titleReg = fields.get("title");
    let title = null;
    if (!titleReg || typeof titleReg.value !== "string" || !wellFormed(titleReg.value)
      || !titleReg.value.trim()) {
      ownReasons.add("malformed:task:title");
    } else {
      title = titleReg.value;
    }

    nodes.set(id, {
      fields, ownReasons, listRaw, parentRaw, title, project,
      rawDeleted, rawPurged, gone: rawDeleted || rawPurged,
    });
    if (parentRaw && parentRaw !== id && idSet.has(parentRaw)) {
      parentMap.set(id, parentRaw);
    }
  }

  // Break concurrent-parent cycles deterministically like native rebuild_tree:
  // in a cycle the task with the greatest (parent stamp, id) loses its parent.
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

  const carriedReasons = (node) => {
    const out = new Set();
    for (const reason of node.ownReasons) {
      // A malformed title describes only this task, not its descendants.
      if (reason !== "malformed:task:title") out.add(reason);
    }
    return out;
  };

  // Resolve effective list and effective deletion upward from topmost ancestors.
  const resolved = new Map();
  for (const id of ids) {
    if (resolved.has(id)) continue;
    const chain = [];
    let current = id;
    let base;
    for (;;) {
      if (resolved.has(current)) { base = resolved.get(current); break; }
      chain.push(current);
      const parent = parentMap.get(current);
      if (parent === undefined) {
        const node = nodes.get(current);
        const list = liveLists.has(node.listRaw) ? node.listRaw : "inbox";
        base = {
          list,
          deleted: node.gone,
          subtreeReasons: carriedReasons(node),
        };
        resolved.set(current, base);
        chain.pop();
        break;
      }
      current = parent;
    }
    for (let position = chain.length - 1; position >= 0; position -= 1) {
      const node = nodes.get(chain[position]);
      const subtreeReasons = new Set(base.subtreeReasons);
      for (const reason of carriedReasons(node)) subtreeReasons.add(reason);
      base = {
        list: base.list,
        deleted: base.deleted || node.gone,
        subtreeReasons,
      };
      resolved.set(chain[position], base);
    }
  }

  const states = new Map();
  for (const id of ids) {
    const node = nodes.get(id);
    const outcome = resolved.get(id);
    const reasons = new Set(node.ownReasons);
    const parentId = parentMap.get(id);
    if (parentId !== undefined) {
      for (const reason of resolved.get(parentId).subtreeReasons) reasons.add(reason);
      if (nodes.get(parentId).project !== true) reasons.add("subtask");
    }
    if (node.rawDeleted) reasons.add("deleted");
    if (node.rawPurged) reasons.add("purged");
    if (outcome.deleted && !node.rawDeleted && !node.rawPurged) reasons.add("ancestor-deleted");
    states.set(id, {
      title: node.title,
      effectiveList: outcome.list,
      reasons,
    });
  }
  return states;
}

function validateAttachment(attachmentId, fields) {
  const reasons = new Set();
  if (!idOk(attachmentId)) reasons.add("malformed:attachment:id");

  const taskReg = fields.get("task");
  let taskId = null;
  let taskLookup = null;
  if (!taskReg || typeof taskReg.value !== "string" || !idOk(taskReg.value)) {
    reasons.add("malformed:attachment:task");
    if (taskReg && typeof taskReg.value === "string" && wellFormed(taskReg.value)) {
      taskId = taskReg.value;
    }
  } else {
    taskId = taskReg.value;
    taskLookup = taskReg.value;
  }

  const nameReg = fields.get("name");
  const name = nameReg?.value;
  if (typeof name !== "string" || !wellFormed(name) || CONTROL_RE.test(name) || !name.trim()) {
    reasons.add("malformed:attachment:name");
  }

  const mimeReg = fields.get("mime");
  const mime = mimeReg?.value;
  if (typeof mime !== "string" || !wellFormed(mime) || CONTROL_RE.test(mime) || !mime.trim()) {
    reasons.add("malformed:attachment:mime");
  }

  const sizeReg = fields.get("size");
  const size = sizeReg?.value;
  if (!Number.isSafeInteger(size) || size <= 0) reasons.add("malformed:attachment:size");

  const hashReg = fields.get("sha256");
  const sha256 = hashReg?.value;
  if (typeof sha256 !== "string" || !SHA256_RE.test(sha256)) {
    reasons.add("malformed:attachment:sha256");
  }

  const deletedReg = fields.get("deleted");
  let deleted = false;
  if (deletedReg) {
    if (typeof deletedReg.value !== "boolean") {
      reasons.add("malformed:attachment:deleted");
    } else {
      deleted = deletedReg.value;
    }
  }
  if (deleted) reasons.add("deleted");

  return {
    reasons,
    taskId,
    taskLookup,
    name: typeof name === "string" ? name : null,
    mime: typeof mime === "string" ? mime : null,
    size: Number.isSafeInteger(size) ? size : null,
    sha256: typeof sha256 === "string" ? sha256 : null,
  };
}

/**
 * Return validated native attachment metadata for one explicitly selected list.
 *
 * `registers` is the strict inventory register Map from webdav-read.mjs. Only
 * attachments of live (not deleted, not purged, not effectively deleted) tasks
 * whose effective list is `options.listId` and which are not subtasks are
 * returned. Excluded/malformed candidates are listed in `skipped` with stable
 * reason codes; they are never returned as downloadable descriptors.
 */
export function projectWebdavAttachments(registers, options) {
  if (!isPlainObject(options)) {
    fail("invalid-options", "Options must be a plain object with listId");
  }
  for (const key of Object.keys(options)) {
    if (key !== "listId") fail("invalid-options", `Unsupported projection option: ${key}`);
  }
  const index = indexRegisters(registers);
  const list = selectList(index, options.listId);
  const tasks = taskStateMap(index);

  const attachments = [];
  const skipped = [];
  const entries = [...(index.byKind.get("attachment") ?? new Map())].sort(([a], [b]) => compare(a, b));
  for (const [id, fields] of entries) {
    const checked = validateAttachment(id, fields);
    const reasons = new Set(checked.reasons);
    let task = null;
    if (checked.taskLookup !== null) {
      task = tasks.get(checked.taskLookup) ?? null;
      if (!task) {
        reasons.add("missing-task");
      } else if (task.effectiveList !== list.remoteId) {
        // Attachments of tasks effectively in another list are not part of this
        // explicit selection, even if their own metadata is malformed.
        continue;
      }
    }
    if (task) {
      for (const reason of task.reasons) reasons.add(reason);
    }
    if (reasons.size) {
      skipped.push({
        id,
        taskId: checked.taskId,
        reasons: [...reasons].sort(compare),
      });
      continue;
    }
    attachments.push({
      id,
      listRemoteId: list.remoteId,
      taskId: checked.taskId,
      taskTitle: task.title,
      name: checked.name,
      mime: checked.mime,
      size: checked.size,
      sha256: checked.sha256,
    });
  }
  skipped.sort((a, b) => compare(a.id, b.id) || compare(a.taskId ?? "", b.taskId ?? ""));
  return {
    listRemoteId: list.remoteId,
    attachments,
    skipped,
  };
}
