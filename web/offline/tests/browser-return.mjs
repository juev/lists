// Pure read-only three-way browser return preview checks (WW6).
// Synthetic native format-2 registers plus version-1 baseline/current exports.
// No I/O, network, IndexedDB, credentials or writes.
import assert from "node:assert/strict";
import {
  BrowserReturnError,
  planReturn,
  previewReturn,
} from "../browser-return.mjs";

const L = "01a2a4ce-fe89-7480-b50d-ce2b59ab569a";
const L2 = "01a2a4ce-fe8a-74da-be1f-7e4503d6f7d1";
const U = {
  n1: "11111111-1111-4111-8111-111111111111",
  n2: "22222222-2222-4222-8222-222222222222",
  n3: "33333333-3333-4333-8333-333333333333",
  n5: "55555555-5555-4555-8555-555555555555",
  n6: "66666666-6666-4666-8666-666666666666",
  n7: "77777777-7777-4777-8777-777777777777",
  n8: "88888888-8888-4888-8888-888888888888",
  n9: "99999999-9999-4999-8999-999999999999",
  n10: "10101010-1010-4010-8010-101010101010",
};

let stampSeq = 0;
const nextStamp = () => `01a2a4cf0000-${(++stampSeq).toString(16).padStart(4, "0")}-1472e9d06223`;
const registerMap = (entries) => {
  const map = new Map();
  for (const [kind, id, field, value, stamp] of entries) {
    map.set(`${kind}\0${id}\0${field}`, {
      kind, id, field, value, stamp: stamp || nextStamp(),
    });
  }
  return map;
};

const registers = registerMap([
  ["list", L, "name", "Home"],
  ["list", L, "pos", "1"],
  ["list", L, "sort", "manual"],
  ["list", L2, "name", "Other"],
  ["list", L2, "pos", "2"],

  // Eligible target: both title and notes changed safely in browser.
  ["task", "t1", "list", L],
  ["task", "t1", "pos", "1"],
  ["task", "t1", "title", "Old title"],
  ["task", "t1", "notes", "Old\r\nnotes"],
  ["task", "t1", "due", "2026-12-25"],
  ["task", "t1", "tag:work", true],
  ["task", "t1", "deleted", false],

  // Browser left unchanged; native changed notes concurrently: no preview row.
  ["task", "t2", "list", L],
  ["task", "t2", "pos", "2"],
  ["task", "t2", "title", "Base two"],
  ["task", "t2", "notes", "native unrelated"],

  // One field conflict (title), other field safe (notes).
  ["task", "t3", "list", L],
  ["task", "t3", "pos", "3"],
  ["task", "t3", "title", "Native title"],
  ["task", "t3", "notes", "base notes"],

  // Both fields conflict.
  ["task", "t3b", "list", L],
  ["task", "t3b", "pos", "4"],
  ["task", "t3b", "title", "Both native title"],
  ["task", "t3b", "notes", "Both native notes"],

  // Browser changed only unsupported fields.
  ["task", "t4", "list", L],
  ["task", "t4", "pos", "5"],
  ["task", "t4", "title", "Unsupported only"],

  // Native ineligible task (attachment).
  ["task", "t5", "list", L],
  ["task", "t5", "pos", "6"],
  ["task", "t5", "title", "Has attachment"],
  ["attachment", "att", "task", "t5"],
  ["attachment", "att", "name", "file.txt"],
  ["attachment", "att", "mime", "text/plain"],
  ["attachment", "att", "size", 10],
  ["attachment", "att", "sha256", "a".repeat(64)],

  // Hidden deleted task with the greatest ordinary pos.
  ["task", "t6", "list", L],
  ["task", "t6", "pos", "z"],
  ["task", "t6", "title", "Deleted hidden"],
  ["task", "t6", "deleted", true],

  // Hidden unsupported task with a dangling parent: top-level and max pos.
  ["task", "t7", "list", L],
  ["task", "t7", "pos", "zz"],
  ["task", "t7", "title", "Dangling parent hidden"],
  ["task", "t7", "parent", "missing-parent"],

  // Repeat task is ineligible.
  ["task", "t8", "list", L],
  ["task", "t8", "pos", "7"],
  ["task", "t8", "title", "Repeat base"],
  ["task", "t8", "repeat", { freq: "daily", interval: 1 }],

  // Exact simple record already returned in an earlier pass (rerun no-op).
  ["task", U.n9, "list", L],
  ["task", U.n9, "pos", "8"],
  ["task", U.n9, "title", "Returned"],
  ["task", U.n9, "notes", "already notes"],

  // Existing incompatible state using a browser-proposed UUID.
  ["task", U.n7, "list", L],
  ["task", U.n7, "pos", "9"],
  ["task", U.n7, "title", "Incompatible existing"],

  // Task whose parent value is a dangling reference to another proposed UUID.
  ["task", "t11", "list", L],
  ["task", "t11", "pos", "10"],
  ["task", "t11", "title", "Dangling owner"],
  ["task", "t11", "parent", U.n8],

  // Existing equal value: browser reached the native value independently.
  ["task", "eq", "list", L],
  ["task", "eq", "pos", "12"],
  ["task", "eq", "title", "Native equal"],

  // Native task moved out of the selected list.
  ["task", "tmoved", "list", L2],
  ["task", "tmoved", "pos", "1"],
  ["task", "tmoved", "title", "Moved native"],

  // Parent and child: child has a huge pos but is not top-level (ignored).
  ["task", "tparent", "list", L],
  ["task", "tparent", "pos", "11"],
  ["task", "tparent", "title", "Parent hidden"],
  ["task", "tparent", "project", true],
  ["task", "tchild", "list", L],
  ["task", "tchild", "pos", "zzz"],
  ["task", "tchild", "title", "Child hidden"],
  ["task", "tchild", "parent", "tparent"],

  // Other list task, out of scope.
  ["task", "tother", "list", L2],
  ["task", "tother", "pos", "2"],
  ["task", "tother", "title", "Other list"],
]);

const listRow = (id, name) => ({
  id, name, color: "", icon: "", archived: false, sort: "manual",
  showDone: false, defaultPriority: "none", defaultDueToday: false,
});
const taskRow = (overrides = {}) => ({
  id: "id", list: L, parent: null, title: "Title", notes: "",
  start: null, due: null, remind: null, priority: "none", tags: [],
  repeat: null, done: null, wontDo: false, project: false, attachments: [],
  ...overrides,
});
const lists = [
  { ...listRow("inbox", ""), id: "inbox" },
  listRow(L, "Home"),
  listRow(L2, "Other"),
];

const base = {
  format: "lists",
  version: 1,
  exported: "2026-01-01T10:00",
  lists,
  tasks: [
    taskRow({ id: "t1", title: "Old title", notes: "Old\r\nnotes", due: "2026-12-25", tags: ["work"], updatedAt: "old" }),
    taskRow({ id: "t2", title: "Base two", notes: "base two notes" }),
    taskRow({ id: "t3", title: "Target", notes: "base notes" }),
    taskRow({ id: "t3b", title: "Both base", notes: "both base" }),
    taskRow({ id: "t4", title: "Unsupported only" }),
    taskRow({ id: "t5", title: "Has attachment" }),
    taskRow({ id: "t6", title: "Deleted hidden base" }),
    taskRow({ id: "t8", title: "Repeat base" }),
    taskRow({ id: "eq", title: "Equal base" }),
    taskRow({ id: "tmoved", title: "Moved base" }),
    taskRow({ id: "tmissing", title: "Missing base" }),
    taskRow({ id: "tdeleted", title: "Deleted in browser base" }),
    taskRow({ id: "tbrowsermoved", title: "Browser moved base" }),
    taskRow({ id: "tother", list: L2, title: "Other list" }),
  ],
};

const browser = {
  format: "lists",
  version: 1,
  exported: "2026-12-24T12:00",
  lists,
  tasks: [
    taskRow({ id: "t1", title: "New title", notes: "New\r\nnotes", due: "2026-12-25", tags: ["work"], updatedAt: "new" }),
    taskRow({ id: "t2", title: "Base two", notes: "base two notes" }),
    taskRow({ id: "t3", title: "Browser title", notes: "browser notes" }),
    taskRow({ id: "t3b", title: "Both browser title", notes: "both browser notes" }),
    taskRow({
      id: "t4", title: "Unsupported only", due: "2026-12-31T18:00",
      priority: "high", tags: ["urgent"], done: "2026-12-30T12:00",
    }),
    taskRow({ id: "t5", title: "Has attachment edited", notes: "edited" }),
    taskRow({ id: "t6", title: "Deleted hidden browser" }),
    taskRow({ id: "t8", title: "Repeat edited" }),
    taskRow({ id: "eq", title: "Native equal" }),
    taskRow({ id: "tmoved", title: "Moved browser" }),
    taskRow({ id: "tmissing", title: "Missing edited" }),
    taskRow({ id: "tbrowsermoved", list: L2, title: "Browser moved" }),
    taskRow({ id: "tother", list: L2, title: "Other list" }),
    taskRow({ id: U.n1, title: "  New task  ", notes: "line1\r\nline2" }),
    taskRow({ id: U.n2, title: "Second new", notes: "" }),
    taskRow({ id: U.n3, title: "Due new", due: "2026-12-31" }),
    taskRow({ id: "new-not-uuid", title: "Bad id" }),
    taskRow({ id: U.n5, list: L2, title: "Other list new" }),
    taskRow({
      id: U.n6, title: "Attached new",
      attachments: [{ name: "a.txt", mime: "text/plain", size: 1, sha256: "a".repeat(64) }],
    }),
    taskRow({ id: U.n7, title: "Reused title" }),
    taskRow({ id: U.n8, title: "Dangling ref" }),
    taskRow({ id: U.n9, title: "Returned", notes: "already notes" }),
    taskRow({ id: U.n10, title: "Tagged new", tags: ["tag"] }),
  ],
};

const inventory = {
  strict: true,
  complete: true,
  vault: { format: 2, id: "01a2a4ce-fed9-731a-bbfb-12f5700d4ca4", root: "lists" },
  registers,
};

const snapshot = (value) => JSON.stringify(value);
const registersBefore = snapshot([...registers.entries()]);
const baseBefore = snapshot(base);
const browserBefore = snapshot(browser);

console.log("== read-only preview rows, conflicts, skips, creations and rerun already");
const preview = previewReturn({ base, browser, inventory, listId: L });
assert.ok(Array.isArray(preview.rows));
assert.equal(snapshot([...registers.entries()]), registersBefore, "registers must not be mutated");
assert.equal(snapshot(base), baseBefore, "base must not be mutated");
assert.equal(snapshot(browser), browserBefore, "browser must not be mutated");

const byKey = new Map(preview.rows.map((row) => [row.key, row]));
assert.equal(byKey.size, preview.rows.length, "row keys must be unique");
const row = (key) => {
  const found = byKey.get(key);
  assert.ok(found, `missing row ${key}; got ${[...byKey.keys()].join(", ")}`);
  return found;
};

// Safe existing update and normalized notes.
const t1 = row("update:t1:title");
assert.equal(t1.kind, "update");
assert.equal(t1.taskId, "t1");
assert.deepEqual(t1.changes, [{ e: "task", id: "t1", f: "title", v: "New title" }]);
assert.deepEqual(row("update:t1:notes").changes, [{ e: "task", id: "t1", f: "notes", v: "New\nnotes" }]);
// Unchanged browser fields produce no rows even when native changed.
assert.equal([...byKey.keys()].some((key) => key.includes("t2")), false);

// Conflict per field does not block the other field on the same task.
assert.equal(row("conflict:t3:title").kind, "conflict");
assert.deepEqual(row("conflict:t3:title"), {
  key: "conflict:t3:title", kind: "conflict", taskId: "t3", field: "title",
  base: "Target", browser: "Browser title", native: "Native title", reason: "both-changed",
});
assert.deepEqual(row("update:t3:notes").changes, [
  { e: "task", id: "t3", f: "notes", v: "browser notes" },
]);
assert.equal(byKey.has("update:t3:title"), false);
// Both conflicting fields have separate conflict rows and no update row.
assert.equal(row("conflict:t3b:title").native, "Both native title");
assert.equal(row("conflict:t3b:notes").native, "Both native notes");
assert.equal(preview.rows.some(row => row.kind === "update" && row.taskId === "t3b"), false);

// Existing equal value is a no-op already row, not an update.
assert.deepEqual(row("already:eq:title"), {
  key: "already:eq:title", kind: "already", taskId: "eq", field: "title",
  base: "Equal base", browser: "Native equal", native: "Native equal", reason: "already-equal",
});
assert.equal(byKey.has("update:eq:title"), false);

// Unsupported field changes are shown and skipped; metadata/time bookkeeping ignored.
for (const [field, baseValue, browserValue, nativeValue] of [
  ["due", null, "2026-12-31T18:00", null],
  ["priority", "none", "high", "none"],
  ["tags", [], ["urgent"], []],
  ["done", null, "2026-12-30T12:00", null],
]) {
  const skipped = row(`skipped:t4:${field}`);
  assert.equal(skipped.kind, "skipped");
  assert.equal(skipped.taskId, "t4");
  assert.equal(skipped.field, field);
  assert.deepEqual(skipped.base, baseValue);
  assert.deepEqual(skipped.browser, browserValue);
  assert.deepEqual(skipped.native, nativeValue);
  assert.equal(skipped.reason, "unsupported-field");
}
assert.equal([...byKey.keys()].some((key) => key.includes("updatedAt")), false,
  "time bookkeeping metadata must be ignored");
assert.equal(preview.rows.some(row => row.kind === "update" && row.taskId === "t4"), false);

// Ineligible, deleted, moved and missing existing tasks are skipped.
for (const [id, reason] of [
  ["t5", "ineligible:attachments"],
  ["t6", "ineligible:deleted"],
  ["t8", "ineligible:repeat"],
  ["tmoved", "moved"],
  ["tmissing", "missing"],
  ["tdeleted", "deleted-in-browser"],
  ["tbrowsermoved", "moved"],
]) {
  const skipped = row(`skipped:${id}`);
  assert.equal(skipped.kind, "skipped");
  assert.equal(skipped.taskId, id);
  assert.equal(skipped.reason, reason);
  assert.equal(preview.rows.some(row => row.kind === "update" && row.taskId === id), false);
}
assert.equal([...byKey.keys()].some((key) => key.includes("tother")), false);

// Simple new tasks are created with normalized values and Rust append order.
const n1 = row(`create:${U.n1}`);
assert.equal(n1.kind, "create");
assert.equal(n1.taskId, U.n1);
assert.deepEqual(n1.changes, [
  { e: "task", id: U.n1, f: "list", v: L },
  { e: "task", id: U.n1, f: "pos", v: "zzV" },
  { e: "task", id: U.n1, f: "title", v: "New task" },
  { e: "task", id: U.n1, f: "notes", v: "line1\nline2" },
]);
const n2 = row(`create:${U.n2}`);
assert.deepEqual(n2.changes, [
  { e: "task", id: U.n2, f: "list", v: L },
  { e: "task", id: U.n2, f: "pos", v: "zzk" },
  { e: "task", id: U.n2, f: "title", v: "Second new" },
]);
assert.ok(n1.changes[1].v < n2.changes[1].v, "sequential creations get ordered append keys");
for (const changes of [n1.changes, n2.changes]) {
  for (const change of changes) {
    assert.deepEqual(Object.keys(change).sort(), ["e", "f", "id", "v"]);
    assert.equal(change.e, "task");
  }
}

for (const [id, reason] of [
  [U.n3, "ineligible-new-task:due"],
  ["new-not-uuid", "invalid-id"],
  [U.n6, "ineligible-new-task:attachments"],
  [U.n7, "id-in-use"],
  [U.n8, "id-in-use"],
  [U.n10, "ineligible-new-task:tags"],
]) {
  const skipped = row(`skipped:${id}`);
  assert.equal(skipped.kind, "skipped");
  assert.equal(skipped.taskId, id);
  assert.equal(skipped.reason, reason);
}
assert.equal(byKey.has(`skipped:${U.n5}`), false, "new task in another list is ignored");
assert.deepEqual(row(`already:${U.n9}`), {
  key: `already:${U.n9}`, kind: "already", taskId: U.n9, reason: "already-returned",
});

// Every update/create row is selectable and carries exact register changes.
const selectable = preview.rows.filter((entry) => entry.kind === "update" || entry.kind === "create");
assert.deepEqual(new Set(selectable.map((entry) => entry.key)), new Set([
  "update:t1:title", "update:t1:notes", "update:t3:notes", `create:${U.n1}`, `create:${U.n2}`,
]));
for (const entry of selectable) {
  assert.ok(Array.isArray(entry.changes) && entry.changes.length > 0);
  for (const change of entry.changes) {
    assert.deepEqual(Object.keys(change).sort(), ["e", "f", "id", "v"]);
    assert.equal(change.e, "task");
    assert.equal(change.id, entry.taskId);
    assert.equal(typeof change.f, "string");
    assert.equal("t" in change || "stamp" in change, false);
  }
}

console.log("== planReturn allowlist and selection validation");
const previewBefore = snapshot(preview);
const plan = planReturn(preview, ["update:t1:title", `create:${U.n2}`, `create:${U.n1}`]);
assert.deepEqual(plan, {
  changes: [
    { e: "task", id: "t1", f: "title", v: "New title" },
    { e: "task", id: U.n1, f: "list", v: L },
    { e: "task", id: U.n1, f: "pos", v: "zzV" },
    { e: "task", id: U.n1, f: "title", v: "New task" },
    { e: "task", id: U.n1, f: "notes", v: "line1\nline2" },
    { e: "task", id: U.n2, f: "list", v: L },
    { e: "task", id: U.n2, f: "pos", v: "zzk" },
    { e: "task", id: U.n2, f: "title", v: "Second new" },
  ],
}, "planReturn should flatten preview row order with exact changes only");
assert.equal(snapshot(preview), previewBefore, "planReturn must not mutate preview");
assert.deepEqual(planReturn(preview, []), { changes: [] });
assert.deepEqual(planReturn(preview, ["update:t3:notes"]), {
  changes: [{ e: "task", id: "t3", f: "notes", v: "browser notes" }],
});

const throwsCode = (fn, code) => assert.throws(fn,
  (error) => error instanceof BrowserReturnError && error.code === code,
  `expected BrowserReturnError ${code}`);
throwsCode(() => planReturn(preview, ["update:t1:title", "update:t1:title"]), "duplicate-selection");
throwsCode(() => planReturn(preview, ["unknown"]), "invalid-selection");
throwsCode(() => planReturn(preview, "update:t1"), "invalid-selection");
throwsCode(() => planReturn(preview, [7]), "invalid-selection");
throwsCode(() => planReturn(preview, ["conflict:t3:title"]), "not-selectable");
throwsCode(() => planReturn(preview, ["skipped:t5"]), "not-selectable");
throwsCode(() => planReturn(preview, ["already:eq:title"]), "not-selectable");
throwsCode(() => planReturn({}, []), "invalid-preview");

console.log("== repeat preview after applying selected plan is a no-op");
const allSelectableKeys = selectable.map((entry) => entry.key);
const allPlan = planReturn(preview, allSelectableKeys);
const appliedRegisters = new Map([...registers].map(([key, value]) => [key, structuredClone(value)]));
let applySeq = 1000;
for (const change of allPlan.changes) {
  appliedRegisters.set(`task\0${change.id}\0${change.f}`, {
    kind: "task", id: change.id, field: change.f,
    value: structuredClone(change.v),
    stamp: `01a2a4cf9999-${(++applySeq).toString(16).padStart(4, "0")}-1472e9d06223`,
  });
}
const rerunPreview = previewReturn({
  base, browser,
  inventory: { ...inventory, registers: appliedRegisters },
  listId: L,
});
assert.equal(rerunPreview.rows.some((entry) => entry.kind === "update" || entry.kind === "create"), false,
  "repeating preview after a full apply must not offer updates or creations");
const rerunByKey = new Map(rerunPreview.rows.map((entry) => [entry.key, entry]));
for (const key of ["already:t1:title", "already:t1:notes", "already:t3:notes",
  `already:${U.n1}`, `already:${U.n2}`]) {
  assert.ok(rerunByKey.has(key), `rerun must mark ${key} already`);
}
assert.equal(rerunByKey.get(`already:${U.n1}`).reason, "already-returned");
assert.equal(rerunByKey.get(`already:${U.n2}`).reason, "already-returned");
assert.equal(rerunByKey.get("conflict:t3:title").reason, "both-changed");
assert.deepEqual(planReturn(rerunPreview, []), { changes: [] });

console.log("== wrong, empty baseline and wrong list checks");
const emptyBase = { format: "lists", version: 1, lists: [], tasks: [] };
throwsCode(() => previewReturn({ base: emptyBase, browser, inventory, listId: L }), "empty-baseline");
throwsCode(() => previewReturn({
  base: {
    ...base, lists: [listRow(L2, "Other")],
    tasks: base.tasks.filter((task) => task.list === L2),
  },
  browser, inventory, listId: L,
}), "baseline-list-missing");
throwsCode(() => previewReturn({
  base,
  browser: {
    ...browser, lists: [listRow(L2, "Other")],
    tasks: browser.tasks.filter((task) => task.list === L2),
  },
  inventory, listId: L,
}), "browser-list-missing");
throwsCode(() => previewReturn({
  base, browser, inventory, listId: "inbox",
}), "inbox-not-bindable");
const missingListRow = listRow("missing-list", "Absent from vault");
throwsCode(() => previewReturn({
  base: { ...base, lists: [...base.lists, missingListRow] },
  browser: { ...browser, lists: [...browser.lists, missingListRow] },
  inventory, listId: "missing-list",
}), "list-not-found");
throwsCode(() => previewReturn({
  base: { ...base, version: 2 }, browser, inventory, listId: L,
}), "invalid-baseline");
throwsCode(() => previewReturn({
  base, browser: { ...browser, format: "other" }, inventory, listId: L,
}), "invalid-browser");
throwsCode(() => previewReturn({ base, browser, inventory: {}, listId: L }), "invalid-inventory");
throwsCode(() => previewReturn({ base, browser, inventory, listId: L, extra: true }), "invalid-options");

const child = taskRow({ id: U.n3, parent: U.n1, title: "Child preceding its parent" });
const withChild = { ...browser, tasks: [child, ...browser.tasks.filter(task => task.id !== child.id)] };
const family = previewReturn({ base, browser: withChild, inventory, listId: L }).rows;
assert.equal(family.find(row => row.taskId === U.n1)?.reason, "ineligible-new-task:children");
assert.equal(family.find(row => row.taskId === U.n3)?.reason, "ineligible-new-task:parent");

const changedWhitespace = structuredClone(inventory);
changedWhitespace.registers.get("task\0t1\0title").value += " ";
changedWhitespace.registers.get("task\0t1\0notes").value = "Old\nnotes";
const rawConflicts = previewReturn({ base, browser, inventory: changedWhitespace, listId: L }).rows;
assert.equal(rawConflicts.find(row => row.key === "conflict:t1:title")?.native, "Old title ");
assert.equal(rawConflicts.find(row => row.key === "conflict:t1:notes")?.native, "Old\nnotes");

const revised = structuredClone(browser);
const revisedTask = revised.tasks.find(task => task.id === "t1");
revisedTask.title = "Bad \ud800";
delete revisedTask.notes;
revised.tasks.find(task => task.id === U.n1).deletedAt = "2026-12-24T08:00";
const undoReference = structuredClone(inventory);
undoReference.registers.set("task\0t1\0undo", {
  kind: "task", id: "t1", field: "undo", value: { subtasks: { [U.n2]: null } }, stamp: nextStamp(),
});
const protectedRows = previewReturn({ base, browser: revised, inventory: undoReference, listId: L }).rows;
assert.equal(protectedRows.find(row => row.key === "skipped:t1:title")?.reason, "invalid-unicode");
assert.equal(protectedRows.find(row => row.key === "skipped:t1:notes")?.reason, "missing-notes");
assert.equal(protectedRows.find(row => row.key === `skipped:${U.n1}`)?.reason, "ineligible-new-task:deletedAt");
assert.equal(protectedRows.find(row => row.key === `skipped:${U.n2}`)?.reason, "id-in-use");
for (const key of ["strict", "complete", "vault"]) {
  const incomplete = { ...inventory };
  delete incomplete[key];
  throwsCode(() => previewReturn({ base, browser, inventory: incomplete, listId: L }), "invalid-inventory");
}

console.log("== encrypted format-4 inventory previews identically and other formats fail closed");
const format4Inventory = { ...inventory, vault: { ...inventory.vault, format: 4 } };
const format4Preview = previewReturn({ base, browser, inventory: format4Inventory, listId: L });
assert.deepEqual(format4Preview, preview, "format-4 strict inventory has the same preview rows");
for (const format of [1, 3, 5, null, "4"]) {
  throwsCode(() => previewReturn({
    base, browser, listId: L,
    inventory: { ...inventory, vault: { ...inventory.vault, format } },
  }), "invalid-inventory");
}

console.log("== inputs remain unchanged after read-only calls");
assert.equal(snapshot([...registers.entries()]), registersBefore);
console.log(JSON.stringify({
  rows: preview.rows.length,
  selectable: selectable.length,
  kinds: preview.rows.reduce((counts, entry) => {
    counts[entry.kind] = (counts[entry.kind] ?? 0) + 1;
    return counts;
  }, {}),
  sample: preview.rows.slice(0, 4),
}, null, 2));
console.log("ALL BROWSER RETURN CHECKS PASSED");
