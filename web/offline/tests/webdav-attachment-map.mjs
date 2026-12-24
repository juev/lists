// Read-only native WebDAV attachment metadata projection checks.
// Uses the checked-in native Rust v0.8.10 oracle fields plus synthetic
// hierarchy/deletion/malformed cases and negative API checks.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  WebdavAttachmentMapError,
  projectWebdavAttachments,
} from "../webdav-attachment-map.mjs";
import { projectWebdavList } from "../webdav-map.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ORACLE = path.join(__dirname, "fixtures", "webdav", "oracle-fields.json");
const rows = JSON.parse(fs.readFileSync(ORACLE, "utf8"));
assert.equal(rows.length, 159, "expected the checked-in 159-row native oracle");

const registersFrom = (input) => new Map(input.map(([kind, id, field, value, stamp]) => [
  `${kind}\u0000${id}\u0000${field}`,
  { kind, id, field, value, stamp },
]));
const cloneRegisters = (map) => new Map([...map].map(([key, value]) => [key, structuredClone(value)]));
const mapSnapshot = (map) => JSON.stringify([...map.entries()]);
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const hash = (digit) => digit.repeat(64);

console.log("== native Rust oracle attachment descriptor");
const oracleRegisters = registersFrom(rows);
const beforeOracle = mapSnapshot(oracleRegisters);
const oracleInbox = projectWebdavAttachments(oracleRegisters, { listId: "inbox" });
assert.equal(mapSnapshot(oracleRegisters), beforeOracle, "projection must not mutate the input Map");
assert.equal(oracleInbox.listRemoteId, "inbox");
assert.deepEqual(oracleInbox.skipped, []);
assert.deepEqual(oracleInbox.attachments, [{
  id: "01a2a4ce-fe91-7554-9dbc-d0f03e13556d",
  listRemoteId: "inbox",
  taskId: "01a2a4ce-fe8e-7236-b4cd-abd1e0feb25b",
  taskTitle: "Buy paint",
  name: "shopping-list.txt",
  mime: "text/plain",
  size: 32,
  sha256: "43423d78695820a53cc5be2065245c0d2cf760f10df3c7fe4529607c313cb7b3",
}]);
for (const listId of [
  "01a2a4ce-fe89-7480-b50d-ce2b59ab569a",
  "01a2a4ce-fe8a-74da-be1f-7e4503d6f7d1",
]) {
  const selected = projectWebdavAttachments(oracleRegisters, { listId });
  assert.deepEqual(selected.attachments, [], `oracle list ${listId} has no attachments`);
  assert.deepEqual(selected.skipped, []);
}
// The writable-task projection remains unchanged: inbox is still unbindable,
// and the attached inbox task remains outside every bindable list.
assert.throws(() => projectWebdavList(oracleRegisters, { listId: "inbox" }),
  (error) => error?.code === "inbox-not-bindable");
assert.ok(projectWebdavList(oracleRegisters, { listId: "01a2a4ce-fe89-7480-b50d-ce2b59ab569a" })
  .tasks.some((task) => task.remoteId === "01a2a4ce-fe9d-75ab-998b-984baf5a2764"));
assert.equal(mapSnapshot(oracleRegisters), beforeOracle, "original oracle Map stays unchanged");
console.log("PASS Rust oracle attachment metadata, selection isolation and unchanged write projection");

console.log("== synthetic hierarchy, deletion and malformed metadata");
let sequence = 0;
const stamp = () => `01a2a4cf0000-${(++sequence).toString(16).padStart(4, "0").toUpperCase()}-1472e9d06223`;
const syntheticRegisters = (entries) => {
  const map = new Map();
  for (const [kind, id, field, value, customStamp] of entries) {
    map.set(`${kind}\u0000${id}\u0000${field}`, {
      kind, id, field, value, stamp: customStamp ?? stamp(),
    });
  }
  return map;
};
const attachmentRows = (id, overrides = {}) => {
  const fields = {
    task: "top",
    name: `${id}.txt`,
    mime: "text/plain",
    size: 10,
    sha256: hash("a"),
    ...overrides,
  };
  return Object.entries(fields)
    .filter(([, value]) => value !== undefined)
    .map(([field, value]) => ["attachment", id, field, value]);
};
const taskRows = (id, overrides = {}) => {
  const fields = { list: "L", title: `Task ${id}`, ...overrides };
  return Object.entries(fields)
    .filter(([, value]) => value !== undefined)
    .map(([field, value]) => ["task", id, field, value]);
};

const CYCLE_A_PARENT_STAMP = "01a2a4cf9999-0002-1472e9d06223";
const CYCLE_B_PARENT_STAMP = "01a2a4cf9999-0001-1472e9d06223";
const syntheticEntries = [
  ["list", "L", "name", "List L"],
  ["list", "L", "pos", "1"],
  ["list", "M", "name", "List M"],
  ["list", "M", "pos", "2"],
  ["list", "D", "name", "Deleted list"],
  ["list", "D", "deleted", true],

  ...taskRows("top"),
  ...taskRows("doneTask", { done: "2026-12-23T21:29" }),
  ...taskRows("project", { project: true }),
  ...taskRows("projectTask", { parent: "project" }),
  ...taskRows("plainParent"),
  ...taskRows("subtask", { parent: "plainParent" }),
  ...taskRows("projectSub", { parent: "projectTask" }),
  ...taskRows("deletedTask", { deleted: true }),
  ...taskRows("purgedTask", { purged: true }),
  ...taskRows("deletedParent", { deleted: true, project: true }),
  ...taskRows("deletedChild", { parent: "deletedParent" }),
  ...taskRows("deletedPlainParent", { deleted: true }),
  ...taskRows("deletedPlainChild", { parent: "deletedPlainParent" }),
  ...taskRows("cycleA", { parent: "cycleB" }),
  ["task", "cycleA", "parent", "cycleB", CYCLE_A_PARENT_STAMP],
  ...taskRows("cycleB", { list: "M", parent: "cycleA" }),
  ["task", "cycleB", "parent", "cycleA", CYCLE_B_PARENT_STAMP],
  ...taskRows("unknownParent", { parent: "no-such-task" }),
  ...taskRows("selfParent", { parent: "selfParent" }),
  ...taskRows("badParent", { parent: 42 }),
  ...taskRows("badProject", { project: "yes" }),
  ...taskRows("badTitle", { title: "   " }),
  ...taskRows("badList", { list: 17 }),
  ...taskRows("emptyList", { list: "" }),
  ["task", "inboxTask", "title", "Task inboxTask"],
  ...taskRows("deletedListTask", { list: "D" }),
  ...taskRows("nonBoolDeleted", { deleted: "true" }),
  ...taskRows("nonBoolPurged", { purged: 1 }),
  ...taskRows("otherTask", { list: "M" }),

  ...attachmentRows("att-cycle-a", { task: "cycleA", sha256: hash("1") }),
  ...attachmentRows("att-done", { task: "doneTask", sha256: hash("2") }),
  ...attachmentRows("att-project", { task: "project", sha256: hash("3") }),
  ...attachmentRows("att-project-task", { task: "projectTask", sha256: hash("4") }),
  ...attachmentRows("att-self-parent", { task: "selfParent", sha256: hash("5") }),
  ...attachmentRows("att-top", { task: "top", name: "top.txt", size: 5, sha256: hash("6") }),
  ...attachmentRows("att-top-second", { task: "top", sha256: hash("7") }),
  ...attachmentRows("att-unknown-parent", { task: "unknownParent", sha256: hash("8") }),

  ...attachmentRows("att-subtask", { task: "subtask" }),
  ...attachmentRows("att-project-sub", { task: "projectSub" }),
  ...attachmentRows("att-deleted-task", { task: "deletedTask" }),
  ...attachmentRows("att-purged-task", { task: "purgedTask" }),
  ...attachmentRows("att-ancestor-deleted", { task: "deletedChild" }),
  ...attachmentRows("att-child-deleted-plain", { task: "deletedPlainChild" }),
  ...attachmentRows("att-cycle-b", { task: "cycleB" }),
  ...attachmentRows("att-bad-parent", { task: "badParent" }),
  ...attachmentRows("att-bad-project", { task: "badProject" }),
  ...attachmentRows("att-bad-title", { task: "badTitle" }),
  ...attachmentRows("att-task-deleted-nonbool", { task: "nonBoolDeleted" }),
  ...attachmentRows("att-bad-purged-nonbool", { task: "nonBoolPurged" }),

  ...attachmentRows("att-deleted", { task: "top", deleted: true }),
  ...attachmentRows("att-missing-meta", { task: "top", name: undefined, mime: undefined, size: undefined, sha256: undefined }),
  ...attachmentRows("att-no-task", { task: undefined }),
  ...attachmentRows("att-bad-name", { task: "top", name: "   " }),
  ...attachmentRows("att-bad-mime", { task: "top", mime: "text/plain\r\n" }),
  ...attachmentRows("att-bad-size-neg", { task: "top", size: -1 }),
  ...attachmentRows("att-bad-size-zero", { task: "top", size: 0 }),
  ...attachmentRows("att-bad-size-float", { task: "top", size: 1.5 }),
  ...attachmentRows("att-bad-size-string", { task: "top", size: "10" }),
  ...attachmentRows("att-bad-size-unsafe", { task: "top", size: 9007199254740992 }),
  ...attachmentRows("att-bad-hash-short", { task: "top", sha256: hash("a").slice(0, 63) }),
  ...attachmentRows("att-bad-hash-traversal", { task: "top", sha256: "../lists.sqlite" }),
  ...attachmentRows("att-bad-hash-upper", { task: "top", sha256: hash("A") }),
  ...attachmentRows("att-bad-deleted-nonbool", { task: "top", deleted: "true" }),
  ...attachmentRows("att-orphan", { task: "ghost-task" }),

  ...attachmentRows("att-inbox", { task: "inboxTask", sha256: hash("9") }),
  ...attachmentRows("att-empty-list", { task: "emptyList", sha256: hash("a") }),
  ...attachmentRows("att-deleted-list", { task: "deletedListTask", sha256: hash("b") }),
  ...attachmentRows("att-bad-list", { task: "badList", sha256: hash("c") }),
  ...attachmentRows("att-other-list", { task: "otherTask", sha256: hash("d") }),
  ...attachmentRows("att-other-malformed", { task: "otherTask", name: "" }),
  ...attachmentRows("a".repeat(201), { task: "top" }),
];

const synthetic = syntheticRegisters(syntheticEntries);
const beforeSynthetic = mapSnapshot(synthetic);
const projected = projectWebdavAttachments(synthetic, { listId: "L" });
assert.equal(mapSnapshot(synthetic), beforeSynthetic, "synthetic input Map must stay unchanged");
assert.equal(projected.listRemoteId, "L");

const included = new Map(projected.attachments.map((item) => [item.id, item]));
assert.deepEqual([...included.keys()], [
  "att-cycle-a",
  "att-done",
  "att-project",
  "att-project-task",
  "att-self-parent",
  "att-top",
  "att-top-second",
  "att-unknown-parent",
]);
assert.deepEqual(included.get("att-top"), {
  id: "att-top",
  listRemoteId: "L",
  taskId: "top",
  taskTitle: "Task top",
  name: "top.txt",
  mime: "text/plain",
  size: 5,
  sha256: hash("6"),
});
assert.equal(included.get("att-project-task").taskTitle, "Task projectTask",
  "children of a project are full tasks and keep their attachments");
assert.equal(included.get("att-cycle-a").taskId, "cycleA");

const skipped = new Map(projected.skipped.map((item) => [item.id, item]));
const expectedSkipped = new Map([
  ["att-ancestor-deleted", ["ancestor-deleted"]],
  ["att-bad-deleted-nonbool", ["malformed:attachment:deleted"]],
  ["att-bad-hash-short", ["malformed:attachment:sha256"]],
  ["att-bad-hash-traversal", ["malformed:attachment:sha256"]],
  ["att-bad-hash-upper", ["malformed:attachment:sha256"]],
  ["a".repeat(201), ["malformed:attachment:id"]],
  ["att-bad-mime", ["malformed:attachment:mime"]],
  ["att-bad-name", ["malformed:attachment:name"]],
  ["att-bad-parent", ["malformed:task:parent"]],
  ["att-bad-project", ["malformed:task:project"]],
  ["att-bad-purged-nonbool", ["malformed:task:purged"]],
  ["att-bad-size-float", ["malformed:attachment:size"]],
  ["att-bad-size-neg", ["malformed:attachment:size"]],
  ["att-bad-size-string", ["malformed:attachment:size"]],
  ["att-bad-size-unsafe", ["malformed:attachment:size"]],
  ["att-bad-size-zero", ["malformed:attachment:size"]],
  ["att-bad-title", ["malformed:task:title"]],
  ["att-child-deleted-plain", ["ancestor-deleted", "subtask"]],
  ["att-cycle-b", ["subtask"]],
  ["att-deleted", ["deleted"]],
  ["att-deleted-task", ["deleted"]],
  ["att-missing-meta", [
    "malformed:attachment:mime",
    "malformed:attachment:name",
    "malformed:attachment:sha256",
    "malformed:attachment:size",
  ]],
  ["att-no-task", ["malformed:attachment:task"]],
  ["att-orphan", ["missing-task"]],
  ["att-project-sub", ["subtask"]],
  ["att-purged-task", ["purged"]],
  ["att-subtask", ["subtask"]],
  ["att-task-deleted-nonbool", ["malformed:task:deleted"]],
]);
assert.equal(skipped.size, expectedSkipped.size);
for (const [id, reasons] of expectedSkipped) {
  assert.equal(skipped.get(id)?.id, id, `skipped entry ${id}`);
  assert.deepEqual(skipped.get(id).reasons, reasons, `reasons for ${id}`);
}
for (const ignored of ["att-inbox", "att-empty-list", "att-deleted-list", "att-bad-list", "att-other-list", "att-other-malformed"]) {
  assert.equal(included.has(ignored), false, `${ignored} must not be included in L`);
  assert.equal(skipped.has(ignored), false, `${ignored} belongs to another effective list and is not reported for L`);
}
assert.equal(skipped.get("att-no-task").taskId, null);
assert.equal(skipped.get("att-orphan").taskId, "ghost-task");
assert.equal(skipped.get("att-bad-name").reasons.includes("malformed:attachment:name"), true);
assert.deepEqual(
  projected.attachments.map((item) => item.id),
  [...projected.attachments.map((item) => item.id)].sort(compare),
  "attachments are sorted by native id",
);
assert.deepEqual(
  projected.skipped.map((item) => item.id),
  [...projected.skipped.map((item) => item.id)].sort(compare),
  "skipped entries are sorted by id",
);
console.log("PASS hierarchy, deletion, malformed attachment/task metadata and selection isolation");

console.log("== cycle determinism, inbox fallbacks and writable projection boundary");
const reversed = new Map([...synthetic].reverse());
assert.deepEqual(projectWebdavAttachments(reversed, { listId: "L" }), projected,
  "cycle break and output must not depend on Map insertion order");

const inboxProjection = projectWebdavAttachments(synthetic, { listId: "inbox" });
assert.deepEqual(inboxProjection.attachments.map((item) => item.id), [
  "att-deleted-list",
  "att-empty-list",
  "att-inbox",
]);
assert.deepEqual(inboxProjection.attachments.map((item) => item.taskId), [
  "deletedListTask",
  "emptyList",
  "inboxTask",
]);
const inboxSkipped = new Map(inboxProjection.skipped.map((item) => [item.id, item]));
assert.deepEqual(inboxSkipped.get("att-bad-list").reasons, ["malformed:task:list"]);
assert.equal(inboxSkipped.has("att-bad-title"), false,
  "tasks effectively outside inbox are not reported for inbox");
assert.ok(inboxSkipped.has("att-no-task") && inboxSkipped.has("att-orphan"),
  "unassociable malformed attachments are explicit skipped entries");

const otherProjection = projectWebdavAttachments(synthetic, { listId: "M" });
assert.deepEqual(otherProjection.attachments.map((item) => item.id), ["att-other-list"]);
assert.deepEqual([...new Map(otherProjection.skipped.map((item) => [item.id, item])).keys()], [
  "att-no-task",
  "att-orphan",
  "att-other-malformed",
]);

const writable = projectWebdavList(synthetic, { listId: "L" });
assert.equal(writable.tasks.some((task) => task.remoteId === "top"), false,
  "attached task stays excluded from writable-task projection");
assert.deepEqual(writable.skipped.find((task) => task.remoteId === "top").reasons, ["attachments"]);
assert.equal(mapSnapshot(synthetic), beforeSynthetic, "input Map remains frozen throughout");
console.log("PASS deterministic cycles, inbox/deleted-list fallback and unchanged write eligibility");

console.log("== negative API and malformed list checks");
const throwsCode = (fn, code, field) => assert.throws(fn,
  (error) => error instanceof WebdavAttachmentMapError && error.code === code
    && (field === undefined || error.field === field));
throwsCode(() => projectWebdavAttachments([], { listId: "L" }), "invalid-registers");
throwsCode(() => projectWebdavAttachments(new Map([[
  "wrong-key", { kind: "list", id: "L", field: "name", value: "L", stamp: "s" },
]]), { listId: "L" }), "invalid-registers");
throwsCode(() => projectWebdavAttachments(new Map([[
  "list\u0000L\u0000name", { kind: "list", id: "L", field: "name", value: "L" },
]]), { listId: "L" }), "invalid-registers");
throwsCode(() => projectWebdavAttachments(oracleRegisters, null), "invalid-options");
throwsCode(() => projectWebdavAttachments(oracleRegisters, { listId: "inbox", password: "x" }), "invalid-options");
for (const badId of ["", "a\u0000b", "a\nb", "a".repeat(201), null, 7]) {
  throwsCode(() => projectWebdavAttachments(oracleRegisters, { listId: badId }), "invalid-list-id");
}
throwsCode(() => projectWebdavAttachments(oracleRegisters, { listId: "missing" }), "list-not-found");
const deletedList = syntheticRegisters([["list", "D", "name", "Deleted"], ["list", "D", "deleted", true]]);
throwsCode(() => projectWebdavAttachments(deletedList, { listId: "D" }), "list-deleted");
const badNameList = syntheticRegisters([["list", "B", "name", "   "]]);
throwsCode(() => projectWebdavAttachments(badNameList, { listId: "B" }), "malformed-list", "name");
const missingNameList = syntheticRegisters([["list", "B", "pos", "1"]]);
throwsCode(() => projectWebdavAttachments(missingNameList, { listId: "B" }), "malformed-list", "name");
const badDeletedList = syntheticRegisters([["list", "B", "name", "List"], ["list", "B", "deleted", "true"]]);
throwsCode(() => projectWebdavAttachments(badDeletedList, { listId: "B" }), "malformed-list", "deleted");
console.log("PASS negative API, deleted/unknown/malformed list rejection");

console.log("ALL WEBDAV ATTACHMENT MAP CHECKS PASSED");
