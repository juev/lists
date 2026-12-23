// Corpus and round-trip checks for the narrow W6 iCalendar codec. Node only, no dependencies.
import assert from "node:assert/strict";
import { decodeVtodo, encodeVtodo, IcalError } from "../caldav-simple.mjs";

const CRLF = "\r\n";
const baseTodo = ["UID:u", "DTSTAMP:20260101T000000Z", "SUMMARY:S"];
const defaultCal = ["VERSION:2.0", "PRODID:-//test//EN"];
const ics = (lines) => lines.join(CRLF);

function wrap({ cal = defaultCal, todos = [baseTodo], tail = [] }) {
  const lines = ["BEGIN:VCALENDAR", ...cal];
  for (const todo of todos) lines.push("BEGIN:VTODO", ...todo, "END:VTODO");
  lines.push(...tail, "END:VCALENDAR", "");
  return lines.join(CRLF);
}
const vtodo = (todo, cal) => wrap({ cal: cal ?? defaultCal, todos: [todo] });
const withExtra = (...extra) => vtodo([...baseTodo, ...extra]);

function expectReject(label, fn, code, { property = null, includes = null } = {}) {
  let error = null;
  try { fn(); } catch (caught) { error = caught; }
  assert.ok(error, `${label}: expected rejection ${code}, but it succeeded`);
  assert.equal(error.name, "IcalError", `${label}: wrong error type: ${error.stack}`);
  assert.equal(error.code, code, `${label}: expected ${code}, got ${error.code}: ${error.message}`);
  if (property !== null) assert.equal(error.property, property, `${label}: wrong property`);
  if (includes !== null) {
    assert.ok(error.message.includes(includes), `${label}: message ${JSON.stringify(error.message)} lacks ${JSON.stringify(includes)}`);
  }
}

const bytes = (text) => Buffer.byteLength(text, "utf8");

function assertCompleteCrlf(body, label) {
  assert.equal(body.endsWith(CRLF), true, `${label}: missing final CRLF`);
  assert.equal(/[^\r]\n|\r[^\n]/.test(body), false, `${label}: found a bare LF or CR`);
  assert.equal(body.includes(CRLF + CRLF), false, `${label}: found a blank line`);
  assert.equal(body.includes(CRLF + "END:VCALENDAR"), true, `${label}: incomplete calendar`);
  const lines = body.slice(0, -CRLF.length).split(CRLF);
  for (const line of lines) {
    assert.ok(bytes(line) <= 75, `${label}: line is ${bytes(line)} UTF-8 bytes: ${JSON.stringify(line)}`);
  }
  return lines;
}

const FULL = [
  "BEGIN:VCALENDAR",
  "VERSION:2.0",
  "PRODID:-//test//EN",
  "BEGIN:VTODO",
  "UID:stable-uid-1",
  "DTSTAMP:20260102T030405Z",
  "LAST-MODIFIED:20260102T030406Z",
  "CREATED:20260101T000000Z",
  "SEQUENCE:7",
  String.raw`SUMMARY:Buy m`,
  String.raw` ilk\, now\; \\ literal`,
  String.raw`DESCRIPTION:Line one\nLine two`,
  "  with fold",
  "DTSTART;VALUE=DATE:20260228",
  "DUE;VALUE=DATE:20260301",
  "PRIORITY:1",
  String.raw`CATEGORIES:home,work-stuff,work\,stuff`,
  "STATUS:NEEDS-ACTION",
  "END:VTODO",
  "END:VCALENDAR",
  "",
].join(CRLF);

const FULL_RECORD = {
  uid: "stable-uid-1",
  title: "Buy milk, now; \\ literal",
  notes: "Line one\nLine two with fold",
  start: "2026-02-28",
  due: "2026-03-01",
  status: "NEEDS-ACTION",
  completed: null,
  dtstamp: "20260102T030405Z",
  priority: "high",
  tags: ["home", "work-stuff", "work,stuff"],
  created: "20260101T000000Z",
  lastModified: "20260102T030406Z",
  sequence: 7,
  prodId: "-//test//EN",
};

console.log("== decode supported fields and literals");
assert.deepEqual(decodeVtodo(FULL), FULL_RECORD);
expectReject("leading continuation", () => decodeVtodo(CRLF + FULL), "malformed-ics");
expectReject("empty input", () => decodeVtodo(""), "malformed-ics");
expectReject("non-string", () => decodeVtodo(null), "invalid-input");
expectReject("NUL control", () => decodeVtodo(vtodo([...baseTodo, "SUMMARY:a\u0000b"])), "malformed-ics");
expectReject("oversize input", () => decodeVtodo("A".repeat(1024 * 1024 + 1)), "input-too-large");

console.log("== deterministic CRLF/folded encode and round-trip");
const encoded = encodeVtodo(FULL_RECORD);
assert.equal(encodeVtodo(FULL_RECORD), encoded, "encode must be deterministic");
const lines = assertCompleteCrlf(encoded, "full encode");
assert.deepEqual(decodeVtodo(encoded), FULL_RECORD);
assert.ok(encoded.includes(`UID:${FULL_RECORD.uid}${CRLF}`), "UID must remain stable");
assert.ok(encoded.includes(`${CRLF}DTSTART;VALUE=DATE:20260228${CRLF}`));
assert.ok(encoded.includes(`${CRLF}DUE;VALUE=DATE:20260301${CRLF}`));
assert.ok(encoded.includes(`${CRLF}PRIORITY:1${CRLF}`));
assert.ok(encoded.includes(`${CRLF}STATUS:NEEDS-ACTION${CRLF}`));
assert.equal(encoded.includes("COMPLETED:"), false);
assert.equal(encoded.includes("PERCENT-COMPLETE"), false);

console.log("== unchanged reuse, LF normalization, metadata inheritance, explicit clears");
assert.equal(encodeVtodo(FULL_RECORD, { source: FULL }), FULL);
const lfSource = FULL.replace(/\r\n/g, "\n");
assert.equal(encodeVtodo(FULL_RECORD, { source: lfSource }), FULL);
const changed = encodeVtodo({ uid: "stable-uid-1", title: "Changed", dtstamp: "20260102T040000Z" }, { source: FULL });
assertCompleteCrlf(changed, "changed update");
assert.deepEqual(decodeVtodo(changed), {
  ...FULL_RECORD,
  title: "Changed",
  dtstamp: "20260102T040000Z",
});
const cleared = decodeVtodo(encodeVtodo({
  uid: "stable-uid-1", title: "Cleared", dtstamp: "20260102T040000Z",
  notes: "", start: null, due: null, completed: null, status: "NEEDS-ACTION",
  priority: "none", tags: [], created: null, lastModified: null, sequence: null,
}, { source: FULL }));
assert.deepEqual([cleared.notes, cleared.start, cleared.due, cleared.priority, cleared.tags,
  cleared.created, cleared.lastModified, cleared.sequence, cleared.completed], ["", null, null, "none", [], null, null, null, null]);
assert.equal(cleared.prodId, "-//test//EN", "PRODID is inherited unless explicitly changed");
const overlongSource = vtodo(["UID:long", "DTSTAMP:20260101T000000Z", `SUMMARY:${"x".repeat(100)}`]);
const overlongRecord = decodeVtodo(overlongSource);
const refolded = encodeVtodo(overlongRecord, { source: overlongSource });
assertCompleteCrlf(refolded, "overlong source refold");
assert.deepEqual(decodeVtodo(refolded), overlongRecord);
expectReject("source unsupported state", () => encodeVtodo(FULL_RECORD, {
  source: vtodo([...baseTodo, "X-LISTS-STATE:abc"]),
}), "unsupported-property", { property: "X-LISTS-STATE", includes: "X-LISTS-STATE" });
expectReject("source non-string", () => encodeVtodo(FULL_RECORD, { source: 1 }), "invalid-input");
expectReject("unknown encode option", () => encodeVtodo(FULL_RECORD, { extra: 1 }), "unsupported-field");

console.log("== UTF-8 byte folding (Cyrillic and four-byte emoji)");
const unicodeRecord = {
  ...FULL_RECORD,
  uid: "unicode-1",
  title: `Купить молоко ${"я".repeat(100)} 😀 ${"Z".repeat(40)}`,
  notes: `строка ${"ж".repeat(120)}\\n😀${"end ".repeat(30)}`,
  tags: ["дом", "work-stuff", "work,stuff", "semi;colon", "back\\slash"],
  priority: "medium",
  status: "COMPLETED",
  completed: "20260102T030405Z",
};
const unicodeBody = encodeVtodo(unicodeRecord);
const unicodeLines = assertCompleteCrlf(unicodeBody, "unicode encode");
assert.ok(unicodeLines.some((line) => line.startsWith(" ")), "unicode summary should fold");
assert.ok(unicodeLines.some((line) => bytes(line) > 50 && bytes(line) <= 75), "fold near byte boundary");
assert.deepEqual(decodeVtodo(unicodeBody), unicodeRecord);

console.log("== completion atomic group normalization and strictness");
const completedIcs = withExtra("STATUS:COMPLETED", "COMPLETED:20260102T030405Z", "PERCENT-COMPLETE:100");
const completed = decodeVtodo(completedIcs);
assert.deepEqual([completed.status, completed.completed], ["COMPLETED", "20260102T030405Z"]);
const completedBody = encodeVtodo({ ...completed, title: "Done now" });
assertCompleteCrlf(completedBody, "completed encode");
assert.ok(completedBody.includes(`${CRLF}STATUS:COMPLETED${CRLF}`));
assert.ok(completedBody.includes(`${CRLF}COMPLETED:20260102T030405Z${CRLF}`));
assert.ok(completedBody.includes(`${CRLF}PERCENT-COMPLETE:100${CRLF}`));
assert.deepEqual(decodeVtodo(completedBody).completed, "20260102T030405Z");
const withoutPercentIcs = withExtra("STATUS:COMPLETED", "COMPLETED:20260102T030405Z");
const withoutPercent = decodeVtodo(withoutPercentIcs);
assert.deepEqual([withoutPercent.status, withoutPercent.completed], ["COMPLETED", "20260102T030405Z"]);
assert.equal(encodeVtodo(withoutPercent, { source: withoutPercentIcs }), withoutPercentIcs, "unchanged reuse keeps accepted group");
const normalizedPercent = encodeVtodo({ ...withoutPercent, title: "Normalized" });
assert.ok(normalizedPercent.includes(`${CRLF}PERCENT-COMPLETE:100${CRLF}`), "changed encode normalizes completion group");
expectReject("completed without timestamp", () => decodeVtodo(withExtra("STATUS:COMPLETED")),
  "invalid-completion", { property: "COMPLETED", includes: "requires an exact UTC COMPLETED" });
expectReject("timestamp without status", () => decodeVtodo(withExtra("COMPLETED:20260102T030405Z")),
  "invalid-completion", { property: "COMPLETED" });
expectReject("timestamp with open status", () => decodeVtodo(withExtra("STATUS:NEEDS-ACTION", "COMPLETED:20260102T030405Z")),
  "invalid-completion", { property: "COMPLETED" });
expectReject("percent while open", () => decodeVtodo(withExtra("PERCENT-COMPLETE:100")),
  "invalid-completion", { property: "PERCENT-COMPLETE" });
expectReject("partial percent", () => decodeVtodo(withExtra("STATUS:COMPLETED", "COMPLETED:20260102T030405Z", "PERCENT-COMPLETE:50")),
  "invalid-completion", { property: "PERCENT-COMPLETE" });
expectReject("completed bad UTC", () => decodeVtodo(withExtra("STATUS:COMPLETED", "COMPLETED:20260102T030405")),
  "invalid-timestamp", { property: "COMPLETED" });
expectReject("completed invalid date", () => decodeVtodo(withExtra("STATUS:COMPLETED", "COMPLETED:20260230T030405Z")),
  "invalid-timestamp", { property: "COMPLETED" });
expectReject("completed lowercase z", () => decodeVtodo(withExtra("STATUS:COMPLETED", "COMPLETED:20260102T030405z")),
  "invalid-timestamp", { property: "COMPLETED" });
expectReject("CANCELLED status", () => decodeVtodo(withExtra("STATUS:CANCELLED")),
  "unsupported-status", { property: "STATUS", includes: "CANCELLED" });
expectReject("IN-PROCESS status", () => decodeVtodo(withExtra("STATUS:IN-PROCESS")),
  "unsupported-status", { property: "STATUS" });
expectReject("lowercase cancelled", () => decodeVtodo(withExtra("STATUS:cancelled")),
  "unsupported-status", { property: "STATUS" });
expectReject("encode completed without timestamp", () => encodeVtodo({ ...FULL_RECORD, status: "COMPLETED", completed: null }),
  "invalid-completion", { property: "COMPLETED" });
expectReject("encode open with timestamp", () => encodeVtodo({ ...FULL_RECORD, status: "NEEDS-ACTION", completed: "20260102T030405Z" }),
  "invalid-completion", { property: "COMPLETED" });
expectReject("encode CANCELLED", () => encodeVtodo({ ...FULL_RECORD, status: "CANCELLED" }),
  "unsupported-status", { property: "STATUS" });
const inferredCompleted = decodeVtodo(encodeVtodo({ ...FULL_RECORD, status: undefined, completed: "20260102T030405Z" }));
assert.deepEqual([inferredCompleted.status, inferredCompleted.completed], ["COMPLETED", "20260102T030405Z"]);

console.log("== dates: date-only and floating-minute, case-insensitive names");
const lowercaseDate = [
  "begin:vcalendar", "version:2.0", "prodid:-//lower//EN", "begin:vtodo",
  "uid:lower-1", "dtstamp:20260101T000000Z", "summary:Hi",
  "dtstart;value=date:20260101", "due;value=date:20260102", "status:needs-action",
  "end:vtodo", "end:vcalendar", "",
].join(CRLF);
const lower = decodeVtodo(lowercaseDate);
assert.deepEqual([lower.uid, lower.start, lower.due, lower.status, lower.prodId],
  ["lower-1", "2026-01-01", "2026-01-02", "NEEDS-ACTION", "-//lower//EN"]);
const leapBody = encodeVtodo({ ...FULL_RECORD, start: "2024-02-29", due: "2024-03-01" });
assert.ok(leapBody.includes(`${CRLF}DTSTART;VALUE=DATE:20240229${CRLF}`));
assert.ok(leapBody.includes(`${CRLF}DUE;VALUE=DATE:20240301${CRLF}`));
assert.deepEqual(decodeVtodo(leapBody).start, "2024-02-29");
const leapMomentBody = encodeVtodo({ ...FULL_RECORD, start: "2024-02-29T23:58", due: "2024-02-29T23:59" });
assert.ok(leapMomentBody.includes(`${CRLF}DTSTART:20240229T235800${CRLF}`));
assert.ok(leapMomentBody.includes(`${CRLF}DUE:20240229T235900${CRLF}`));
assert.deepEqual(decodeVtodo(leapMomentBody).due, "2024-02-29T23:59");

console.log("== date pair type and ordering");
for (const [label, lines] of [
  ["date start datetime due", ["DTSTART;VALUE=DATE:20260101", "DUE:20260102T120000"]],
  ["datetime start date due", ["DTSTART:20260101T120000", "DUE;VALUE=DATE:20260102"]],
]) {
  expectReject(`decode ${label}`, () => decodeVtodo(withExtra(...lines)),
    "date-type-mismatch", { property: "DUE" });
}
for (const [label, lines] of [
  ["date equal", ["DTSTART;VALUE=DATE:20260101", "DUE;VALUE=DATE:20260101"]],
  ["date reversed", ["DTSTART;VALUE=DATE:20260102", "DUE;VALUE=DATE:20260101"]],
  ["datetime equal", ["DTSTART:20260101T120000", "DUE:20260101T120000"]],
  ["datetime reversed", ["DTSTART:20260101T120100", "DUE:20260101T120000"]],
]) {
  expectReject(`decode ${label}`, () => decodeVtodo(withExtra(...lines)),
    "invalid-date-order", { property: "DUE" });
}
const datePair = decodeVtodo(withExtra("DTSTART;VALUE=DATE:20260101", "DUE;VALUE=DATE:20260102"));
assert.deepEqual([datePair.start, datePair.due], ["2026-01-01", "2026-01-02"]);
const momentPair = decodeVtodo(withExtra("DTSTART:20260101T120000", "DUE:20260101T120100"));
assert.deepEqual([momentPair.start, momentPair.due], ["2026-01-01T12:00", "2026-01-01T12:01"]);
for (const [label, change, code] of [
  ["encode mixed types", { start: "2026-01-01", due: "2026-01-02T12:00" }, "date-type-mismatch"],
  ["encode equal dates", { start: "2026-01-01", due: "2026-01-01" }, "invalid-date-order"],
  ["encode reversed datetimes", { start: "2026-01-01T12:01", due: "2026-01-01T12:00" }, "invalid-date-order"],
]) {
  expectReject(label, () => encodeVtodo({ ...FULL_RECORD, ...change }), code, { property: "DUE" });
}
expectReject("encode source due before start", () => encodeVtodo({
  uid: FULL_RECORD.uid, title: FULL_RECORD.title, dtstamp: FULL_RECORD.dtstamp, due: "2026-02-27",
}, { source: FULL }), "invalid-date-order", { property: "DUE" });
expectReject("encode source due type change", () => encodeVtodo({
  uid: FULL_RECORD.uid, title: FULL_RECORD.title, dtstamp: FULL_RECORD.dtstamp, due: "2026-03-01T12:00",
}, { source: FULL }), "date-type-mismatch", { property: "DUE" });

for (const [label, line, code, property] of [
  ["missing VALUE=DATE", "DTSTART:20260101", "invalid-date", "DTSTART"],
  ["bad date with VALUE=DATE", "DTSTART;VALUE=DATE:20260230", "invalid-date", "DTSTART"],
  ["datetime with VALUE=DATE", "DUE;VALUE=DATE:20260101T120000", "ambiguous-date", "DUE"],
  ["explicit DATE-TIME", "DUE;VALUE=DATE-TIME:20260101T120000", "unsupported-parameter", "DUE"],
  ["TZID", "DUE;TZID=Europe/Moscow:20260101T120000", "unsupported-parameter", "DUE"],
  ["UTC start", "DTSTART:20260101T120000Z", "unsupported-date", "DTSTART"],
  ["non-leap Feb 29", "DUE:20260229T120000", "invalid-date", "DUE"],
  ["hour 24", "DUE:20260101T240000", "invalid-date", "DUE"],
  ["minute 60", "DUE:20260101T126000", "invalid-date", "DUE"],
  ["seconds precision", "DUE:20260101T120030", "unsupported-date-precision", "DUE"],
  ["short time", "DUE:20260101T1200", "invalid-date", "DUE"],
  ["extra date parameter", "DUE;VALUE=DATE;X=1:20260101", "unsupported-parameter", "DUE"],
]) {
  expectReject(`date ${label}`, () => decodeVtodo(withExtra(line)), code, { property });
}
for (const [label, value, property] of [
  ["start", "2026-02-30", "DTSTART"], ["due", "2026-01-01T24:00", "DUE"],
  ["start", "2026-1-01", "DTSTART"], ["due", "2026-01-01T12:00Z", "DUE"],
]) {
  expectReject(`encode bad date ${label} ${value}`, () => encodeVtodo({ ...FULL_RECORD, [label]: value }),
    "invalid-date", { property });
}

console.log("== refusal: unsupported properties, parameters, components");
for (const line of [
  "X-LISTS-STATE:abc",
  "RRULE:FREQ=DAILY",
  "RDATE:20260102T000000Z",
  "EXDATE:20260102T000000Z",
  "RECURRENCE-ID:20260101T000000Z",
  "ATTACH:https://example.org/file.pdf",
  "RELATED-TO;RELTYPE=PARENT:other",
  "X-OTHER:keep",
  "LOCATION:Somewhere",
  "CLASS:PUBLIC",
  "URL:https://example.org",
]) {
  const property = line.split(/[:;]/)[0];
  expectReject(`unsupported property ${property}`, () => decodeVtodo(withExtra(line)),
    "unsupported-property", { property, includes: property });
}
for (const line of [
  "SUMMARY;LANGUAGE=en:Hi",
  "DESCRIPTION;ALTREP=\"cid:x\":Hi",
  "STATUS;X=1:NEEDS-ACTION",
  "CATEGORIES;LANGUAGE=en:home",
  "UID;X=1:u",
]) {
  const property = line.split(/[:;]/)[0];
  const todo = [...baseTodo.filter((item) => item.split(":")[0] !== property), line];
  expectReject(`unsupported parameter on ${property}`, () => decodeVtodo(vtodo(todo)),
    "unsupported-parameter", { property, includes: "Unsupported parameter" });
}
for (const component of ["VALARM", "VEVENT", "VTIMEZONE", "VJOURNAL", "VTODO"]) {
  const todo = component === "VTODO"
    ? ["UID:u", "DTSTAMP:20260101T000000Z", "SUMMARY:S", "BEGIN:VTODO", "UID:inner", "END:VTODO"]
    : [...baseTodo, `BEGIN:${component}`, "UID:nested", `END:${component}`];
  expectReject(`nested/unsupported component ${component}`, () => decodeVtodo(vtodo(todo)),
    "unsupported-component", { component, includes: component });
}
expectReject("sibling VEVENT", () => decodeVtodo(wrap({
  todos: [[...baseTodo, "BEGIN:VEVENT", "UID:e", "END:VEVENT"]],
})), "unsupported-component", { component: "VEVENT" });
expectReject("top-level VEVENT", () => decodeVtodo(ics(["BEGIN:VEVENT", "UID:e", "END:VEVENT", ""])),
  "not-vcalendar", { component: "VEVENT" });
expectReject("no VTODO", () => decodeVtodo(ics(["BEGIN:VCALENDAR", ...defaultCal, "END:VCALENDAR", ""])),
  "no-vtodo", { component: "VTODO" });
expectReject("two VTODOs", () => decodeVtodo(wrap({ todos: [baseTodo, ["UID:v", "DTSTAMP:20260101T000000Z", "SUMMARY:T"]] })),
  "multiple-vtodo", { component: "VTODO" });
for (const line of ["CALSCALE:GREGORIAN", "X-WR-CALNAME:Tasks", "METHOD:REQUEST"]) {
  const property = line.split(":")[0];
  expectReject(`calendar property ${property}`, () => decodeVtodo(wrap({
    cal: [...defaultCal, line], todos: [baseTodo],
  })), "unsupported-property", { property });
}

console.log("== refusal: missing, duplicate, misplaced, malformed");
expectReject("missing VERSION", () => decodeVtodo(wrap({ cal: ["PRODID:-//test//EN"] })),
  "missing-property", { property: "VERSION" });
expectReject("missing PRODID", () => decodeVtodo(wrap({ cal: ["VERSION:2.0"] })),
  "missing-property", { property: "PRODID" });
expectReject("bad VERSION", () => decodeVtodo(wrap({ cal: ["VERSION:1.0", "PRODID:-//test//EN"] })),
  "invalid-property", { property: "VERSION" });
expectReject("duplicate VERSION", () => decodeVtodo(wrap({ cal: [...defaultCal, "VERSION:2.0"] })),
  "duplicate-property", { property: "VERSION" });
expectReject("duplicate PRODID", () => decodeVtodo(wrap({ cal: [...defaultCal, "PRODID:-//x//EN"] })),
  "duplicate-property", { property: "PRODID" });
expectReject("empty PRODID", () => decodeVtodo(wrap({ cal: ["VERSION:2.0", "PRODID:"] })),
  "invalid-property", { property: "PRODID" });
for (const [line, property] of [
  ["UID:u", "UID"], ["DTSTAMP:20260101T000000Z", "DTSTAMP"], ["SUMMARY:S", "SUMMARY"],
]) {
  const missing = baseTodo.filter((item) => item.split(":")[0] !== property);
  expectReject(`missing ${property}`, () => decodeVtodo(vtodo(missing)), "missing-property", { property });
}
for (const [line, property] of [
  ["UID:u2", "UID"], ["DTSTAMP:20260101T000001Z", "DTSTAMP"], ["SUMMARY:Other", "SUMMARY"],
  ["DESCRIPTION:a", "DESCRIPTION"], ["DTSTART;VALUE=DATE:20260101", "DTSTART"],
  ["DUE:20260101T120000", "DUE"], ["STATUS:NEEDS-ACTION", "STATUS"],
  ["STATUS:COMPLETED", "STATUS"], ["PERCENT-COMPLETE:100", "PERCENT-COMPLETE"],
  ["PRIORITY:1", "PRIORITY"], ["CREATED:20260101T000000Z", "CREATED"],
  ["LAST-MODIFIED:20260101T000000Z", "LAST-MODIFIED"], ["SEQUENCE:1", "SEQUENCE"],
]) {
  const extra = property === "STATUS" && line === "STATUS:COMPLETED"
    ? [line, "COMPLETED:20260102T030405Z"] : [line];
  const todo = property === "STATUS" && line === "STATUS:COMPLETED"
    ? [...baseTodo, "STATUS:NEEDS-ACTION", ...extra] : [...baseTodo, line, line];
  expectReject(`duplicate ${property}`, () => decodeVtodo(vtodo(todo)), "duplicate-property", { property });
}
const duplicateCompleted = withExtra("STATUS:COMPLETED", "COMPLETED:20260101T000000Z", "COMPLETED:20260101T000001Z");
expectReject("duplicate COMPLETED", () => decodeVtodo(duplicateCompleted), "duplicate-property", { property: "COMPLETED" });
for (const line of [
  "VERSION:2.0", "PRODID:-//x//EN",
]) {
  const property = line.split(":")[0];
  expectReject(`calendar property in VTODO ${property}`, () => decodeVtodo(withExtra(line)),
    "unsupported-property", { property });
}
expectReject("todo property at calendar level", () => decodeVtodo(ics([
  "BEGIN:VCALENDAR", ...defaultCal, "UID:x", "BEGIN:VTODO", ...baseTodo, "END:VTODO", "END:VCALENDAR", "",
])), "unsupported-property", { property: "UID" });
expectReject("calendar property in VTODO SUMMARY", () => decodeVtodo(withExtra("SUMMARY:S")), "duplicate-property", { property: "SUMMARY" });

for (const [label, text, code, property] of [
  ["leading fold", CRLF + FULL, "malformed-ics", null],
  ["blank internal line", FULL.replace("UID:stable-uid-1" + CRLF, "UID:stable-uid-1" + CRLF + CRLF), "malformed-ics", null],
  ["line without colon", vtodo([...baseTodo, "BROKEN"]), "malformed-ics", null],
  ["unclosed VTODO", ics(["BEGIN:VCALENDAR", ...defaultCal, "BEGIN:VTODO", ...baseTodo]), "malformed-ics", null],
  ["mismatched END", ics(["BEGIN:VCALENDAR", ...defaultCal, "BEGIN:VTODO", ...baseTodo, "END:VEVENT", "END:VCALENDAR", ""]), "malformed-ics", null],
  ["content after calendar", ics(["BEGIN:VCALENDAR", ...defaultCal, "BEGIN:VTODO", ...baseTodo, "END:VTODO", "END:VCALENDAR", "SUMMARY:late", ""]), "malformed-ics", null],
  ["two calendars", FULL + FULL, "malformed-ics", null],
  ["empty BEGIN component", vtodo([...baseTodo, "BEGIN:"]), "malformed-ics", null],
  ["parameter on BEGIN", ics(["BEGIN:VCALENDAR;X=1", ...defaultCal, "BEGIN:VTODO", ...baseTodo, "END:VTODO", "END:VCALENDAR", ""]), "malformed-ics", null],
  ["malformed parameter", withExtra("SUMMARY;X:y"), "malformed-ics", null],
  ["unclosed quote", withExtra('SUMMARY;LANGUAGE="en:Hi'), "malformed-ics", null],
  ["duplicate parameter", vtodo([...baseTodo, "DUE;VALUE=DATE;VALUE=DATE:20260101"]), "duplicate-parameter", "DUE"],
  ["bad escape", vtodo([...baseTodo, String.raw`DESCRIPTION:bad\q`]), "malformed-escape", "DESCRIPTION"],
  ["trailing backslash", vtodo([...baseTodo.filter((item) => !item.startsWith("SUMMARY:")), "SUMMARY:bad\\"]), "malformed-escape", "SUMMARY"],
]) {
  expectReject(label, () => decodeVtodo(text), code, { property });
}
expectReject("blank SUMMARY", () => decodeVtodo(vtodo(["UID:u", "DTSTAMP:20260101T000000Z", "SUMMARY:   "])),
  "invalid-property", { property: "SUMMARY" });
expectReject("UID surrounding whitespace", () => decodeVtodo(vtodo(["UID: u ", "DTSTAMP:20260101T000000Z", "SUMMARY:S"])),
  "invalid-property", { property: "UID" });
expectReject("bad STATUS token", () => decodeVtodo(withExtra("STATUS:NEEDS ACTION")), "invalid-property", { property: "STATUS" });
expectReject("bad PRIORITY", () => decodeVtodo(withExtra("PRIORITY:10")), "invalid-property", { property: "PRIORITY" });
expectReject("nonnumeric PRIORITY", () => decodeVtodo(withExtra("PRIORITY:high")), "invalid-property", { property: "PRIORITY" });
expectReject("negative SEQUENCE", () => decodeVtodo(withExtra("SEQUENCE:-1")), "invalid-property", { property: "SEQUENCE" });
expectReject("large SEQUENCE", () => decodeVtodo(withExtra("SEQUENCE:2147483648")), "invalid-property", { property: "SEQUENCE" });
expectReject("leading-zero SEQUENCE", () => decodeVtodo(withExtra("SEQUENCE:01")), "invalid-property", { property: "SEQUENCE" });
expectReject("bad CREATED", () => decodeVtodo(withExtra("CREATED:20260101T000000")), "invalid-timestamp", { property: "CREATED" });
expectReject("overlong category", () => decodeVtodo(withExtra(`CATEGORIES:${"a".repeat(197)}`)),
  "unsupported-category", { property: "CATEGORIES" });
expectReject("empty category item", () => decodeVtodo(withExtra("CATEGORIES:a,,b")), "invalid-property", { property: "CATEGORIES" });
expectReject("category escape", () => decodeVtodo(withExtra(String.raw`CATEGORIES:bad\q`)), "malformed-escape", { property: "CATEGORIES" });

console.log("== encode input validation and refusal");
for (const [label, change, code, property] of [
  ["unknown repeat field", { repeat: { freq: "daily" } }, "unsupported-field", "repeat"],
  ["unknown attachments field", { attachments: [] }, "unsupported-field", "attachments"],
  ["unknown done alias", { done: "2026-01-01T12:00" }, "unsupported-field", "done"],
  ["missing uid", { uid: undefined }, "missing-property", "UID"],
  ["missing title", { title: undefined }, "missing-property", "SUMMARY"],
  ["missing dtstamp", { dtstamp: undefined }, "missing-property", "DTSTAMP"],
  ["blank title", { title: "  " }, "invalid-property", "SUMMARY"],
  ["bad UID whitespace", { uid: " u" }, "invalid-property", "UID"],
  ["bad dtstamp", { dtstamp: "20260101T000000" }, "invalid-timestamp", "DTSTAMP"],
  ["bad priority", { priority: "urgent" }, "invalid-property", "PRIORITY"],
  ["bad sequence", { sequence: -1 }, "invalid-property", "SEQUENCE"],
  ["bad created", { created: "20260101T000000" }, "invalid-timestamp", "CREATED"],
  ["bad lastModified", { lastModified: "x" }, "invalid-timestamp", "LAST-MODIFIED"],
  ["empty prodId", { prodId: "" }, "invalid-property", "PRODID"],
  ["non-string notes", { notes: 5 }, "invalid-text", "DESCRIPTION"],
  ["CR in notes", { notes: "a\r\nb" }, "invalid-text", "DESCRIPTION"],
  ["control in notes", { notes: "a\u0007b" }, "invalid-text", "DESCRIPTION"],
  ["tags not array", { tags: "home" }, "invalid-property", "CATEGORIES"],
  ["uppercase tag", { tags: ["Home"] }, "invalid-tag", "CATEGORIES"],
  ["space tag", { tags: ["two words"] }, "invalid-tag", "CATEGORIES"],
  ["empty tag", { tags: [""] }, "invalid-tag", "CATEGORIES"],
  ["duplicate tag", { tags: ["home", "home"] }, "invalid-tag", "CATEGORIES"],
  ["overlong tag", { tags: ["a".repeat(197)] }, "invalid-tag", "CATEGORIES"],
  ["lone surrogate", { notes: "\ud800" }, "invalid-text", "DESCRIPTION"],
]) {
  expectReject(`encode ${label}`, () => encodeVtodo({ ...FULL_RECORD, ...change }), code, { property });
}
expectReject("encode non-object", () => encodeVtodo(null), "invalid-input");
assert.equal(decodeVtodo(encodeVtodo({ ...FULL_RECORD, tags: ["semi;colon", "back\\slash", "comma,inside", "дом"] })).tags.join("|"),
  "semi;colon|back\\slash|comma,inside|дом");
for (const [priority, expected] of [["high", "1"], ["medium", "5"], ["low", "9"]]) {
  const body = encodeVtodo({ ...FULL_RECORD, priority });
  assert.ok(body.includes(`${CRLF}PRIORITY:${expected}${CRLF}`), priority);
  assert.equal(decodeVtodo(body).priority, priority);
}
for (const [wire, priority] of [["1", "high"], ["5", "medium"], ["9", "low"]]) {
  const record = decodeVtodo(withExtra(`PRIORITY:${wire}`));
  assert.equal(record.priority, priority, wire);
}
for (const wire of ["0", "2", "3", "4", "6", "7", "8"]) {
  expectReject(`lossy PRIORITY:${wire}`, () => decodeVtodo(withExtra(`PRIORITY:${wire}`)),
    "lossy-priority", { property: "PRIORITY" });
}
assert.equal(decodeVtodo(encodeVtodo({ ...FULL_RECORD, priority: "none" })).priority, "none");
assert.equal(decodeVtodo(encodeVtodo({ ...FULL_RECORD, tags: [] })).tags.length, 0);

console.log("== metadata is refused rather than rewritten lossily");
for (const [label, line] of [
  ["mixed-case category", String.raw`CATEGORIES:Home`],
  ["spaced category", String.raw`CATEGORIES:Work Stuff`],
  ["duplicate normalized category", String.raw`CATEGORIES:work-stuff,work\,stuff,work-stuff`],
  ["non-canonical category escape", "CATEGORIES:work;stuff"],
]) {
  expectReject(`decode ${label}`, () => decodeVtodo(withExtra(line)),
    "lossy-category", { property: "CATEGORIES" });
}
expectReject("empty CATEGORIES", () => decodeVtodo(withExtra("CATEGORIES:")),
  "invalid-property", { property: "CATEGORIES" });
expectReject("two CATEGORIES properties", () => decodeVtodo(withExtra("CATEGORIES:home", "CATEGORIES:work")),
  "duplicate-property", { property: "CATEGORIES" });
const lossyPrioritySource = vtodo([...baseTodo, "PRIORITY:4"]);
expectReject("title edit with lossy priority source", () => encodeVtodo({
  uid: "u", title: "Changed", dtstamp: "20260102T000000Z",
}, { source: lossyPrioritySource }), "lossy-priority", { property: "PRIORITY" });
const lossyCategoriesSource = vtodo([...baseTodo, String.raw`CATEGORIES:Work Stuff,work-stuff,Home`]);
expectReject("title edit with lossy categories source", () => encodeVtodo({
  uid: "u", title: "Changed", dtstamp: "20260102T000000Z",
}, { source: lossyCategoriesSource }), "lossy-category", { property: "CATEGORIES" });
const canonicalMetaSource = vtodo([
  ...baseTodo, "PRIORITY:1", String.raw`CATEGORIES:home,work-stuff,work\,stuff`,
]);
const canonicalMetaEdited = encodeVtodo({
  uid: "u", title: "Edited", dtstamp: "20260102T000000Z",
}, { source: canonicalMetaSource });
assert.ok(canonicalMetaEdited.includes(`${CRLF}PRIORITY:1${CRLF}`));
assert.ok(canonicalMetaEdited.includes(`${CRLF}${String.raw`CATEGORIES:home,work-stuff,work\,stuff`}${CRLF}`));
assert.deepEqual(decodeVtodo(canonicalMetaEdited).tags, ["home", "work-stuff", "work,stuff"]);

console.log("== source identity and multiline summary refusal");
const uidSource = vtodo(["UID:a", "DTSTAMP:20260101T000000Z", "SUMMARY:S"]);
expectReject("source UID change", () => encodeVtodo({
  uid: "b", title: "Changed", dtstamp: "20260102T000000Z",
}, { source: uidSource }), "immutable-uid", { property: "UID" });
const uidEdit = encodeVtodo({
  uid: "a", title: "Changed", dtstamp: "20260102T000000Z",
}, { source: uidSource });
assert.equal(decodeVtodo(uidEdit).uid, "a");
expectReject("decode multiline SUMMARY", () => decodeVtodo(vtodo([
  "UID:u", "DTSTAMP:20260101T000000Z", String.raw`SUMMARY:A\nB`,
])), "unsupported-summary", { property: "SUMMARY" });
expectReject("encode multiline title", () => encodeVtodo({ ...FULL_RECORD, title: "A\nB" }),
  "unsupported-summary", { property: "SUMMARY" });
const longTitle = "A".repeat(100);
const foldedTitle = encodeVtodo({ ...FULL_RECORD, title: longTitle });
assert.ok(foldedTitle.includes(`${CRLF} `), "long single-line title still folds");
assert.equal(decodeVtodo(foldedTitle).title, longTitle);

console.log("ALL CODE-POINT CHECKS PASSED");