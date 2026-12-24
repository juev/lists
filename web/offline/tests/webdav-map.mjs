// Pure native register -> eligible list/task projection and write-plan checks.
// Uses the checked-in native Rust v0.8.10 oracle fields plus synthetic safe/unsafe cases.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  WebdavMapError,
  normalizeNotes,
  planWebdavTaskWrite,
  projectWebdavList,
} from "../webdav-map.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ORACLE = path.join(__dirname, "fixtures", "webdav", "oracle-fields.json");
const rows = JSON.parse(fs.readFileSync(ORACLE, "utf8"));
assert.equal(rows.length, 159, "expected the checked-in 159-row native oracle");
assert.deepEqual(rows.map(([kind, id, field]) => `${kind}\0${id}\0${field}`),
  [...rows.map(([kind, id, field]) => `${kind}\0${id}\0${field}`)]
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)), "oracle rows must be sorted");

const registersFrom = (input) => new Map(input.map(([kind, id, field, value, stamp]) => [
  `${kind}\0${id}\0${field}`,
  { kind, id, field, value, stamp },
]));
const cloneRegisters = (map) => new Map([...map].map(([key, value]) => [key, structuredClone(value)]));
const mapSnapshot = (map) => JSON.stringify([...map.entries()]);
const fieldRows = (input, kind, id) => input.filter(([k, i]) => k === kind && i === id);
const registersObject = (input, kind, id) => Object.fromEntries(
  fieldRows(input, kind, id)
    .sort((a, b) => (a[2] < b[2] ? -1 : a[2] > b[2] ? 1 : 0))
    .map(([k, i, f, value, stamp]) => [f, { kind: k, id: i, field: f, value, stamp }]),
);

const HOME = "01a2a4ce-fe89-7480-b50d-ce2b59ab569a";
const WORK = "01a2a4ce-fe8a-74da-be1f-7e4503d6f7d1";
const TARGET = "01a2a4ce-fe9d-75ab-998b-984baf5a2764";
const IDS = {
  project: "01a2a4ce-fe8b-73e8-a7d4-1020f123bdb8",
  meals: "01a2a4ce-fe92-71a2-92e8-a913774e6c6c",
  recipes: "01a2a4ce-fe9b-75fe-8f58-a9fe6841843f",
  grocery: "01a2a4ce-fe9c-7496-925b-ca6b6dc34580",
  cabinets: "01a2a4ce-feae-72d8-8e43-e0fe73de44a3",
  countertop: "01a2a4ce-feb2-7686-9e4a-6be57ac8f82d",
  samples: "01a2a4ce-feb6-7585-a7f2-704b4bd64122",
  plants: "01a2a4ce-feba-7401-92d4-3c2d27938dd4",
  invoice: "01a2a4ce-fea7-72f7-a207-8a0056d2d83e",
  archive: "01a2a4ce-feac-76cb-a2d2-c4840947df2d",
};

console.log("== native oracle projection");
const oracleRegisters = registersFrom(rows);
const beforeOracle = mapSnapshot(oracleRegisters);
const home = projectWebdavList(oracleRegisters, { listId: HOME });
assert.equal(mapSnapshot(oracleRegisters), beforeOracle, "projection must not mutate the input register Map");
assert.equal(home.list.remoteId, HOME);
assert.equal(home.list.name, "Home");
assert.deepEqual(home.list.settings, {
  color: "", icon: "", sort: "manual", showDone: false,
  defaultPriority: "none", defaultDueToday: false, archived: false,
});
assert.deepEqual(home.list.registers, registersObject(rows, "list", HOME));
assert.equal(home.maxStamp, rows.map((row) => row[4]).sort().at(-1));

assert.deepEqual(new Set(home.tasks.map((task) => task.remoteId)), new Set([
  TARGET,
  "01a2a4ce-fec3-734c-b179-bcae32ff6c75", // Renew car insurance
  "01a2a4ce-fecc-7345-a23f-48a7198763d2", // Clean garage shelf
  "01a2a4ce-fed5-72f1-8956-89b9f0c1b23f", // Pay electricity bill
  "01a2a4ce-fee8-73f7-980c-9e00f60edfb0", // Buy sandpaper
]));
assert.equal(home.skipped.length, 8);

const target = home.tasks.find((task) => task.remoteId === TARGET);
assert.ok(target, "fixture target 01a2a4ce-fe9d-75ab-998b-984baf5a2764 is genuinely eligible");
assert.equal(target.title, "Call electrician about outlets");
assert.equal(target.notes, "Ask about the kitchen outlets and the new circuit.");
assert.deepEqual(target.readOnly, {
  start: null,
  due: "2026-12-30",
  remind: null,
  priority: "high",
  tags: ["errand", "renovate"],
  done: null,
  wontDo: false,
  project: false,
});
assert.deepEqual(target.relations, {
  effectiveListRemoteId: HOME,
  effectiveDeleted: false,
  parentRemoteId: null,
  descendantRemoteIds: [],
  project: false,
  deleted: false,
  purged: false,
  repeat: false,
  logOfRemoteId: null,
  logRecordRemoteIds: [],
  attachmentRemoteIds: [],
});
assert.deepEqual(target.registers, registersObject(rows, "task", TARGET));
assert.equal(target.registers.title.stamp, "01a2a4cefee3-0000-1472e9d06223",
  "tail log title register and its newer stamp must be preserved");

const homeSkipped = new Map(home.skipped.map((task) => [task.remoteId, task]));
const expectedSkipped = new Map([
  [IDS.project, ["descendants", "project"]],
  [IDS.meals, ["descendants", "repeat"]],
  [IDS.recipes, ["linkage"]],
  [IDS.grocery, ["linkage"]],
  [IDS.cabinets, ["linkage"]],
  [IDS.countertop, ["descendants", "linkage"]],
  [IDS.samples, ["linkage"]],
  [IDS.plants, ["repeat"]],
]);
for (const [id, reasons] of expectedSkipped) {
  assert.equal(homeSkipped.get(id)?.eligible, false, `task ${id} must be skipped`);
  assert.deepEqual(homeSkipped.get(id).reasons, reasons, `reasons for ${id}`);
}
assert.ok(homeSkipped.get(IDS.project).relations.descendantRemoteIds.includes(IDS.samples),
  "project relations must identify transitive descendants");
assert.equal(homeSkipped.get(IDS.recipes).relations.parentRemoteId, IDS.meals);
assert.equal(homeSkipped.get(IDS.plants).relations.repeat, true);
assert.equal(homeSkipped.get(IDS.project).relations.project, true);

const work = projectWebdavList(oracleRegisters, { listId: WORK });
assert.deepEqual(new Set(work.tasks.map((task) => task.remoteId)), new Set([
  "01a2a4ce-fea2-7074-9be3-fd28492c6756", // Review proposal
  IDS.invoice, // Send invoice
  IDS.archive, // Archive old notes
  "01a2a4ce-febe-74b0-bcb4-85144f824b82", // Read offline architecture notes
  "01a2a4ce-fed0-7681-8e30-81a0dd4ae822", // Plan weekend trip
]));
assert.equal(work.skipped.length, 0);
const invoice = work.tasks.find((task) => task.remoteId === IDS.invoice);
const archive = work.tasks.find((task) => task.remoteId === IDS.archive);
assert.equal(invoice.readOnly.done, "2026-12-23T21:29");
assert.equal(invoice.readOnly.wontDo, false);
assert.equal(archive.readOnly.done, "2026-12-23T21:29");
assert.equal(archive.readOnly.wontDo, true);
assert.equal(mapSnapshot(oracleRegisters), beforeOracle, "input Map remains frozen throughout");

assert.throws(() => projectWebdavList(oracleRegisters, { listId: "inbox" }),
  (error) => error instanceof WebdavMapError && error.code === "inbox-not-bindable");
assert.throws(() => projectWebdavList(oracleRegisters, { listId: "missing-list" }),
  (error) => error instanceof WebdavMapError && error.code === "list-not-found");
assert.throws(() => projectWebdavList(oracleRegisters, { listId: HOME, password: "x" }),
  (error) => error instanceof WebdavMapError && error.code === "invalid-options");
console.log("PASS native oracle Home/Work projection, target eligibility, exact registers and stamps");

console.log("== synthetic eligibility, read-only fields and unsafe write rejection");
let sequence = 0;
const stamp = () => `01a2a4cf0000-${(++sequence).toString(16).padStart(4, "0").toUpperCase()}-1472e9d06223`;
const syntheticRegisters = (entries) => {
  const map = new Map();
  for (const [kind, id, field, value] of entries) {
    map.set(`${kind}\0${id}\0${field}`, { kind, id, field, value, stamp: stamp() });
  }
  return map;
};
const synthetic = syntheticRegisters([
  ["list", "L", "name", "Synthetic"],
  ["list", "L", "pos", "1"],
  ["list", "L", "color", "#123456"],
  ["list", "L", "icon", "star"],
  ["list", "L", "sort", "priority"],
  ["list", "L", "show_done", true],
  ["list", "L", "default_priority", 2],
  ["list", "L", "default_due", true],
  ["list", "L", "archived", true],

  ["task", "simple", "list", "L"],
  ["task", "simple", "pos", "1"],
  ["task", "simple", "title", "Old title"],
  ["task", "simple", "notes", "Line one\r\nLine two\r\n"],
  ["task", "simple", "start", "2026-12-24"],
  ["task", "simple", "due", "2026-12-29T18:00"],
  ["task", "simple", "remind", "2026-12-29T17:30"],
  ["task", "simple", "priority", 3],
  ["task", "simple", "tag:beta", true],
  ["task", "simple", "tag:alpha", true],
  ["task", "simple", "tag:removed", false],
  ["task", "simple", "done", "2026-12-23T21:29"],
  ["task", "simple", "wont", "2026-12-23T21:29"],
  ["task", "simple", "foreign:field", { x: [1, 2] }],

  ["task", "open", "list", "L"],
  ["task", "open", "title", "No notes register"],

  ["task", "foreign", "list", "L"],
  ["task", "foreign", "title", "Foreign field task"],
  ["task", "foreign", "future", { keep: true }],

  ["task", "parent", "list", "L"],
  ["task", "parent", "title", "Parent"],
  ["task", "parent", "pos", "2"],
  ["task", "child", "list", "L"],
  ["task", "child", "title", "Child"],
  ["task", "child", "parent", "parent"],

  ["task", "deletedparent", "list", "L"],
  ["task", "deletedparent", "title", "Deleted parent"],
  ["task", "deletedparent", "deleted", true],
  ["task", "orphan", "list", "L"],
  ["task", "orphan", "title", "Child of deleted"],
  ["task", "orphan", "parent", "deletedparent"],

  ["task", "deleted", "list", "L"],
  ["task", "deleted", "title", "Deleted"],
  ["task", "deleted", "deleted", true],
  ["task", "purged", "list", "L"],
  ["task", "purged", "title", "Purged"],
  ["task", "purged", "purged", true],

  ["task", "repeat", "list", "L"],
  ["task", "repeat", "title", "Repeating"],
  ["task", "repeat", "repeat", { freq: "weekly", interval: 1 }],
  ["task", "logtarget", "list", "L"],
  ["task", "logtarget", "title", "Repeat target"],
  ["task", "logtarget", "repeat", { freq: "daily", interval: 1 }],
  ["task", "logrecord", "list", "L"],
  ["task", "logrecord", "title", "Repeat record"],
  ["task", "logrecord", "log_of", "logtarget"],

  ["task", "attached", "list", "L"],
  ["task", "attached", "title", "Has attachment"],
  ["attachment", "att", "task", "attached"],
  ["attachment", "att", "name", "file.txt"],
  ["attachment", "att", "mime", "text/plain"],
  ["attachment", "att", "size", 10],
  ["attachment", "att", "sha256", "a".repeat(64)],

  ["task", "project", "list", "L"],
  ["task", "project", "title", "Project"],
  ["task", "project", "project", true],
  ["task", "projectchild", "list", "L"],
  ["task", "projectchild", "title", "Project child"],
  ["task", "projectchild", "parent", "project"],

  ["task", "malformed", "list", "L"],
  ["task", "malformed", "title", "Malformed fields"],
  ["task", "malformed", "priority", 9],
  ["task", "malformed", "due", "not-a-date"],
]);

const beforeSynthetic = mapSnapshot(synthetic);
const projected = projectWebdavList(synthetic, { listId: "L" });
assert.equal(mapSnapshot(synthetic), beforeSynthetic, "synthetic input Map must stay unchanged");
assert.deepEqual(projected.list.settings, {
  color: "#123456", icon: "star", sort: "priority", showDone: true,
  defaultPriority: "medium", defaultDueToday: true, archived: true,
});
assert.deepEqual(new Set(projected.tasks.map((task) => task.remoteId)), new Set(["simple", "open", "foreign"]));

const simple = projected.tasks.find((task) => task.remoteId === "simple");
assert.equal(simple.title, "Old title");
assert.equal(simple.notes, "Line one\nLine two\n");
assert.equal(simple.registers.notes.value, "Line one\r\nLine two\r\n",
  "raw CRLF notes register remains intact in the source register view");
assert.deepEqual(simple.readOnly, {
  start: "2026-12-24",
  due: "2026-12-29T18:00",
  remind: "2026-12-29T17:30",
  priority: "high",
  tags: ["alpha", "beta"],
  done: "2026-12-23T21:29",
  wontDo: true,
  project: false,
});
assert.deepEqual(simple.registers["foreign:field"].value, { x: [1, 2] });

const open = projected.tasks.find((task) => task.remoteId === "open");
assert.equal(open.notes, "");
assert.equal(open.registers.notes, undefined, "absent notes register is not synthesized");

const skipped = new Map(projected.skipped.map((task) => [task.remoteId, task]));
const syntheticReasons = new Map([
  ["parent", ["descendants"]],
  ["child", ["linkage"]],
  ["deletedparent", ["deleted", "descendants"]],
  ["orphan", ["ancestor-deleted", "linkage"]],
  ["deleted", ["deleted"]],
  ["purged", ["purged"]],
  ["repeat", ["repeat"]],
  ["logtarget", ["log_records", "repeat"]],
  ["logrecord", ["log_of"]],
  ["attached", ["attachments"]],
  ["project", ["descendants", "project"]],
  ["projectchild", ["linkage"]],
  ["malformed", ["malformed:due", "malformed:priority"]],
]);
for (const [id, reasons] of syntheticReasons) {
  assert.equal(skipped.get(id)?.eligible, false, `synthetic task ${id} must be skipped`);
  assert.deepEqual(skipped.get(id).reasons, reasons, `synthetic reasons for ${id}`);
}
assert.deepEqual(skipped.get("attached").relations.attachmentRemoteIds, ["att"]);
assert.equal(skipped.get("logrecord").relations.logOfRemoteId, "logtarget");
assert.equal(skipped.get("logtarget").relations.repeat, true);
assert.deepEqual(skipped.get("parent").relations.descendantRemoteIds, ["child"]);

const noMutation = JSON.stringify(projected);
const allUnsafeFields = ["due", "start", "done", "deleted", "purged", "parent", "repeat", "list", "project", "foreign:field", "undo", "unknown"];
for (const field of allUnsafeFields) {
  assert.throws(() => planWebdavTaskWrite(projected, "simple", { [field]: "x" }),
    (error) => error instanceof WebdavMapError && error.code === "unsupported-field" && error.field === field,
    `write of unsupported field ${field} must be rejected`);
}
for (const [id, reasons] of syntheticReasons) {
  assert.throws(() => planWebdavTaskWrite(projected, id, { title: "Changed" }),
    (error) => error instanceof WebdavMapError && error.code === "ineligible-task"
      && JSON.stringify(error.reasons) === JSON.stringify(reasons),
    `write to ineligible task ${id} must be rejected`);
}
assert.throws(() => planWebdavTaskWrite(projected, "not-here", { title: "X" }),
  (error) => error instanceof WebdavMapError && error.code === "task-not-found");
for (const title of ["", "   ", 7, undefined]) {
  assert.throws(() => planWebdavTaskWrite(projected, "simple", { title }),
    (error) => error instanceof WebdavMapError && error.code === "invalid-title");
}
assert.throws(() => planWebdavTaskWrite(projected, "simple", { notes: null }),
  (error) => error instanceof WebdavMapError && error.code === "invalid-notes");
assert.throws(() => planWebdavTaskWrite({}, "simple", { title: "X" }),
  (error) => error instanceof WebdavMapError && error.code === "invalid-projection");
assert.deepEqual(planWebdavTaskWrite(projected, "simple", { title: "  Old title  " }),
  { remoteId: "simple", listRemoteId: "L", changed: false, changes: [] });
assert.deepEqual(planWebdavTaskWrite(projected, "open", {}),
  { remoteId: "open", listRemoteId: "L", changed: false, changes: [] });
assert.equal(JSON.stringify(projected), noMutation, "write planning must not mutate the projection");

console.log("PASS synthetic blockers, relations, read-only fields and rejected writes");

console.log("== exact normalized notes round-trip and changed-only registers");
const titleOnly = planWebdavTaskWrite(projected, "simple", { title: "  New title  " });
assert.equal(titleOnly.changed, true);
assert.equal(titleOnly.changes.length, 1);
assert.equal(titleOnly.changes[0].field, "title");
assert.equal(titleOnly.changes[0].value, "New title");
assert.deepEqual(titleOnly.changes[0].previous, simple.registers.title);

const sameNotes = planWebdavTaskWrite(projected, "simple", { notes: "Line one\r\nLine two\r\n" });
assert.equal(sameNotes.changed, false, "normalized-equal notes must not rewrite the raw CRLF register");
assert.deepEqual(sameNotes.changes, []);

const spaced = "  Leading and trailing spaces are intentional.\r\n\r\n";
const notesPlan = planWebdavTaskWrite(projected, "simple", {
  notes: spaced,
});
assert.equal(notesPlan.changes.length, 1);
assert.equal(notesPlan.changes[0].field, "notes");
assert.equal(notesPlan.changes[0].value, "  Leading and trailing spaces are intentional.\n\n");
assert.deepEqual(notesPlan.changes[0].previous, simple.registers.notes);

const openNotes = planWebdavTaskWrite(projected, "open", { notes: "  first\r\nline  " });
assert.equal(openNotes.changes[0].previous, null, "absent notes register has no fabricated previous register");
assert.equal(openNotes.changes[0].value, "  first\nline  ");

function applyPlan(map, remoteId, plan, newStamp) {
  const next = cloneRegisters(map);
  for (const change of plan.changes) {
    const key = `task\0${remoteId}\0${change.field}`;
    next.set(key, { kind: "task", id: remoteId, field: change.field, value: change.value, stamp: newStamp });
  }
  return next;
}
const nextStamp = "01a2a4cf9999-0001-1472e9d06223";
const afterNotes = projectWebdavList(applyPlan(synthetic, "simple", notesPlan, nextStamp), { listId: "L" });
const afterSimple = afterNotes.tasks.find((task) => task.remoteId === "simple");
assert.equal(afterSimple.notes, "  Leading and trailing spaces are intentional.\n\n");
assert.equal(afterSimple.registers.notes.value, "  Leading and trailing spaces are intentional.\n\n");
assert.equal(afterSimple.registers.notes.stamp, nextStamp);
assert.deepEqual(afterSimple.registers.title, simple.registers.title);
assert.deepEqual(afterSimple.registers["foreign:field"], simple.registers["foreign:field"]);
assert.equal(mapSnapshot(synthetic), beforeSynthetic, "applying a plan to a copy leaves source registers intact");

const afterOpen = projectWebdavList(applyPlan(synthetic, "open", openNotes, nextStamp), { listId: "L" });
const afterOpenTask = afterOpen.tasks.find((task) => task.remoteId === "open");
assert.equal(afterOpenTask.notes, "  first\nline  ");
assert.equal(afterOpenTask.registers.notes.stamp, nextStamp);

const targetNotes = "  Edited target\r\nnotes with \u00a0 space\n\n";
const targetPlan = planWebdavTaskWrite(home, TARGET, { notes: targetNotes });
assert.equal(targetPlan.changes.length, 1);
assert.equal(targetPlan.changes[0].field, "notes");
assert.equal(targetPlan.changes[0].value, "  Edited target\nnotes with \u00a0 space\n\n");
assert.deepEqual(targetPlan.changes[0].previous, target.registers.notes);
assert.equal(planWebdavTaskWrite(home, TARGET, { notes: target.notes }).changed, false);
const afterTarget = projectWebdavList(applyPlan(oracleRegisters, TARGET, targetPlan, nextStamp), { listId: HOME });
const targetAfter = afterTarget.tasks.find((task) => task.remoteId === TARGET);
assert.equal(targetAfter.notes, "  Edited target\nnotes with \u00a0 space\n\n");
assert.equal(targetAfter.registers.notes.value, "  Edited target\nnotes with \u00a0 space\n\n");
assert.deepEqual(targetAfter.registers.due, target.registers.due);
assert.deepEqual(targetAfter.registers.title, target.registers.title);
assert.equal(mapSnapshot(oracleRegisters), beforeOracle, "original native oracle Map stays unchanged");

assert.equal(normalizeNotes("a\r\nb\rc\nd"), "a\nb\nc\nd");
assert.equal(normalizeNotes("  keep \n\n"), "  keep \n\n");
assert.throws(() => normalizeNotes(12), TypeError);

console.log("PASS exact normalized notes round-trip, changed-only registers and preserved source timestamps");
console.log("ALL WEBDAV MAP CHECKS PASSED");
