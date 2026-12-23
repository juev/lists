// Deliberately narrow, pure iCalendar codec for W6 VTODOs.
// No network, storage, UI, timezone conversion or dependency on the read/edit adapter.
// Unsupported or lossy input is rejected with an IcalError rather than rewritten.

const CRLF = "\r\n";
const MAX_INPUT_BYTES = 1024 * 1024;
const DEFAULT_PRODID = "-//org.evsyukov//Lists//EN";
const MAX_TAG_BYTES = 196;
const UTF8 = new TextEncoder();

const UTC_RE = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/;
const WIRE_DATE_RE = /^(\d{4})(\d{2})(\d{2})$/;
const WIRE_MINUTE_RE = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})$/;
const APP_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const APP_MINUTE_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/;

export class IcalError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "IcalError";
    this.code = code;
    this.property = details.property ?? null;
    this.component = details.component ?? null;
  }
}

const reject = (code, message, details) => { throw new IcalError(code, message, details); };

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function wellFormed(value) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) return false;
  }
  return true;
}

const isLeapYear = (year) => year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
const daysInMonth = (year, month) =>
  [31, isLeapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];

function validYmd(year, month, day) {
  return Number.isInteger(year) && year >= 1 && year <= 9999
    && Number.isInteger(month) && month >= 1 && month <= 12
    && Number.isInteger(day) && day >= 1 && day <= daysInMonth(year, month);
}

function validTime(hour, minute, second) {
  return Number.isInteger(hour) && hour >= 0 && hour <= 23
    && Number.isInteger(minute) && minute >= 0 && minute <= 59
    && Number.isInteger(second) && second >= 0 && second <= 59;
}

function validateUtcStamp(value, label, property = label) {
  const code = "invalid-timestamp";
  if (typeof value !== "string") reject(code, `${label} must be a UTC timestamp`, { property });
  const match = UTC_RE.exec(value);
  if (!match) reject(code, `${label} must be an exact YYYYMMDDTHHMMSSZ UTC timestamp`, { property });
  const [year, month, day, hour, minute, second] = match.slice(1).map(Number);
  if (!validYmd(year, month, day) || !validTime(hour, minute, second)) {
    reject(code, `${label} is not a real UTC date and time`, { property });
  }
  return value;
}

function validateAppMoment(value, label, property = label) {
  const code = "invalid-date";
  if (typeof value !== "string") reject(code, `${label} must be YYYY-MM-DD or YYYY-MM-DDTHH:MM`, { property });
  let match = APP_DATE_RE.exec(value);
  if (match) {
    const [year, month, day] = match.slice(1).map(Number);
    if (!validYmd(year, month, day)) reject(code, `${label} is not a real calendar date`, { property });
    return value;
  }
  match = APP_MINUTE_RE.exec(value);
  if (match) {
    const [year, month, day, hour, minute] = match.slice(1).map(Number);
    if (!validYmd(year, month, day) || !validTime(hour, minute, 0)) {
      reject(code, `${label} is not a real local date and minute`, { property });
    }
    return value;
  }
  reject(code, `${label} must be YYYY-MM-DD or YYYY-MM-DDTHH:MM`, { property });
}

const momentKind = (value) => (value.length === 10 ? "date" : "datetime");

function validateDatePair(start, due) {
  if (start === null || due === null) return;
  if (momentKind(start) !== momentKind(due)) {
    reject("date-type-mismatch", "DTSTART and DUE must have the same value type", { property: "DUE" });
  }
  if (due <= start) {
    reject("invalid-date-order", "DUE must be later than DTSTART", { property: "DUE" });
  }
}

function validateUid(value) {
  if (typeof value !== "string" || !value) reject("invalid-property", "UID must be a non-empty string", { property: "UID" });
  if (!wellFormed(value) || /[\u0000-\u001f\u007f]/.test(value)) {
    reject("invalid-property", "UID contains unsupported control characters", { property: "UID" });
  }
  if (value !== value.trim()) reject("invalid-property", "UID must not have surrounding whitespace", { property: "UID" });
  return value;
}

function validateProdId(value) {
  if (typeof value !== "string" || !value.trim()) {
    reject("invalid-property", "PRODID must be a non-empty string", { property: "PRODID" });
  }
  if (!wellFormed(value) || /[\u0000-\u001f\u007f]/.test(value)) {
    reject("invalid-property", "PRODID contains unsupported control characters", { property: "PRODID" });
  }
  return value;
}

// RFC 5545 TEXT unescaping. Unknown escapes are rejected instead of guessed.
function unescapeText(raw, property) {
  let out = "";
  for (let index = 0; index < raw.length; index += 1) {
    const char = raw[index];
    if (char !== "\\") {
      out += char;
      continue;
    }
    const next = raw[index + 1];
    if (next === undefined) {
      reject("malformed-escape", `${property} ends with an incomplete escape`, { property });
    }
    if (next === "\\" || next === "," || next === ";") out += next;
    else if (next === "n" || next === "N") out += "\n";
    else reject("malformed-escape", `${property} uses an unsupported escape \\${next}`, { property });
    index += 1;
  }
  return out;
}

function validateText(value, label, property) {
  if (typeof value !== "string" || !wellFormed(value)) {
    reject("invalid-text", `${label} must be a valid Unicode string`, { property });
  }
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 0x0a || code === 0x09) continue;
    if (code < 0x20 || code === 0x7f) {
      reject("invalid-text", `${label} contains unsupported control characters`, { property });
    }
  }
  return value;
}

function escapeText(value, label, property) {
  validateText(value, label, property);
  return value
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\n/g, "\\n");
}

function splitRawLines(text) {
  const lines = text.split(/\r\n|\n|\r/);
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function unfold(text) {
  if (typeof text !== "string") reject("invalid-input", "iCalendar input must be a string");
  if (!text) reject("malformed-ics", "iCalendar input is empty");
  if (!wellFormed(text)) reject("invalid-input", "iCalendar input is not valid Unicode");
  if (UTF8.encode(text).byteLength > MAX_INPUT_BYTES) {
    reject("input-too-large", `iCalendar input exceeds ${MAX_INPUT_BYTES} bytes`);
  }
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code === 0x09 || code === 0x0a || code === 0x0d) continue;
    if (code < 0x20 || code === 0x7f) {
      reject("malformed-ics", "iCalendar contains an unsupported control character");
    }
  }
  const rawLines = splitRawLines(text);
  const lines = [];
  for (let index = 0; index < rawLines.length; index += 1) {
    const raw = rawLines[index];
    if (raw.startsWith(" ") || raw.startsWith("\t")) {
      if (!lines.length) reject("malformed-ics", `Line ${index + 1} starts with a fold without a previous line`);
      lines[lines.length - 1].text += raw.slice(1);
    } else {
      if (!raw) reject("malformed-ics", `Line ${index + 1} is blank`);
      lines.push({ text: raw, line: index + 1 });
    }
  }
  if (!lines.length) reject("malformed-ics", "iCalendar input has no content lines");
  return lines;
}

function splitOutsideQuotes(value, separator) {
  const parts = [];
  let start = 0;
  let quoted = false;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (char === '"') quoted = !quoted;
    else if (char === separator && !quoted) {
      parts.push(value.slice(start, index));
      start = index + 1;
    }
  }
  if (quoted) reject("malformed-ics", "Property parameters have an unclosed quote");
  parts.push(value.slice(start));
  return parts;
}

function parseContentLine(line, lineNumber) {
  let colon = -1;
  let quoted = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (char === '"') quoted = !quoted;
    else if (char === ":" && !quoted) { colon = index; break; }
  }
  if (colon <= 0) reject("malformed-ics", `Line ${lineNumber} is not a property with a colon`);
  if (quoted) reject("malformed-ics", `Line ${lineNumber} has an unclosed quote in its property name`);
  const head = line.slice(0, colon);
  const value = line.slice(colon + 1);
  const segments = splitOutsideQuotes(head, ";");
  const name = segments[0];
  if (!/^[A-Za-z0-9-]+$/.test(name)) {
    reject("malformed-ics", `Line ${lineNumber} has an invalid property name`);
  }
  const params = [];
  const seen = new Set();
  for (const segment of segments.slice(1)) {
    const eq = segment.indexOf("=");
    if (eq <= 0) reject("malformed-ics", `Line ${lineNumber} has a malformed parameter`);
    const paramName = segment.slice(0, eq);
    if (!/^[A-Za-z0-9-]+$/.test(paramName)) {
      reject("malformed-ics", `Line ${lineNumber} has an invalid parameter name`);
    }
    const upper = paramName.toUpperCase();
    if (seen.has(upper)) reject("duplicate-parameter", `Duplicate parameter ${upper} on ${name.toUpperCase()}`, { property: name.toUpperCase() });
    seen.add(upper);
    let rawValue = segment.slice(eq + 1);
    if (rawValue.startsWith('"')) {
      if (rawValue.length < 2 || !rawValue.endsWith('"') || rawValue.slice(1, -1).includes('"')) {
        reject("malformed-ics", `Line ${lineNumber} has a malformed quoted parameter`);
      }
      rawValue = rawValue.slice(1, -1);
    } else if (rawValue.includes('"')) {
      reject("malformed-ics", `Line ${lineNumber} has a malformed parameter value`);
    }
    if (!rawValue) reject("malformed-ics", `Line ${lineNumber} has an empty parameter value`);
    params.push({ name: upper, value: rawValue });
  }
  return { name: name.toUpperCase(), params, value, line: lineNumber };
}

function parseComponentLines(text) {
  const lines = unfold(text);
  const stack = [];
  let root = null;
  let rootClosed = false;
  for (const { text: line, line: lineNumber } of lines) {
    const prop = parseContentLine(line, lineNumber);
    if (prop.name === "BEGIN" || prop.name === "END") {
      if (prop.params.length) {
        reject("malformed-ics", `Line ${lineNumber} has parameters on ${prop.name}`);
      }
      const component = prop.value;
      if (!component || component !== component.trim() || !/^[A-Za-z0-9-]+$/.test(component)) {
        reject("malformed-ics", `Line ${lineNumber} has an invalid component name`);
      }
      const name = component.toUpperCase();
      if (prop.name === "BEGIN") {
        if (!stack.length) {
          if (name !== "VCALENDAR") {
            reject("not-vcalendar", `Expected VCALENDAR, found ${name}`, { component: name });
          }
          if (root) reject("malformed-ics", "Multiple VCALENDAR components are not supported", { component: name });
          rootClosed = false;
          root = { name, props: [], subs: [] };
          stack.push(root);
        } else if (stack.length === 1 && stack[0].name === "VCALENDAR" && name === "VTODO") {
          if (stack[0].subs.some((sub) => sub.name === "VTODO")) {
            reject("multiple-vtodo", "Only one VTODO is supported", { component: "VTODO" });
          }
          const todo = { name, props: [], subs: [] };
          stack[0].subs.push(todo);
          stack.push(todo);
        } else {
          reject("unsupported-component", `Unsupported component: ${name}`, { component: name });
        }
      } else {
        if (!stack.length) reject("malformed-ics", `Line ${lineNumber} ends a component that is not open`);
        if (stack[stack.length - 1].name !== name) {
          reject("malformed-ics", `Line ${lineNumber} ends ${name} while ${stack[stack.length - 1].name} is open`);
        }
        stack.pop();
        if (!stack.length) rootClosed = true;
      }
      continue;
    }
    if (!stack.length) {
      reject(rootClosed ? "malformed-ics" : "not-vcalendar",
        `Line ${lineNumber} is outside a component`);
    }
    stack[stack.length - 1].props.push(prop);
  }
  if (stack.length || !root || !rootClosed) reject("malformed-ics", "Unterminated iCalendar component");
  const todos = root.subs.filter((sub) => sub.name === "VTODO");
  if (!todos.length) reject("no-vtodo", "No VTODO component found", { component: "VTODO" });
  if (todos.length > 1) reject("multiple-vtodo", "Only one VTODO is supported", { component: "VTODO" });
  return { root, todo: todos[0] };
}

function rejectParams(prop) {
  if (prop.params.length) {
    reject("unsupported-parameter",
      `Unsupported parameter ${prop.params[0].name} on ${prop.name}`,
      { property: prop.name });
  }
}

function parseWireMoment(prop) {
  const { name, value } = prop;
  if (!prop.params.length) {
    if (value.endsWith("Z")) {
      reject("unsupported-date", `${name} must be date-only or floating local time, not UTC`, { property: name });
    }
    const match = WIRE_MINUTE_RE.exec(value);
    if (!match) reject("invalid-date", `${name} is not a valid iCalendar date or floating date-time`, { property: name });
    const [year, month, day, hour, minute, second] = match.slice(1).map(Number);
    if (!validYmd(year, month, day) || !validTime(hour, minute, 0)) {
      reject("invalid-date", `${name} is not a real date and time`, { property: name });
    }
    if (second !== 0) {
      reject("unsupported-date-precision", `${name} has seconds; only minute precision is supported`, { property: name });
    }
    return `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}`;
  }
  if (prop.params.length === 1 && prop.params[0].name === "VALUE") {
    const valueType = prop.params[0].value.toUpperCase();
    if (valueType !== "DATE") {
      reject("unsupported-parameter", `Unsupported VALUE=${prop.params[0].value} on ${name}; only VALUE=DATE is supported`, { property: name });
    }
    const match = WIRE_DATE_RE.exec(value);
    if (!match) {
      reject("ambiguous-date", `${name} with VALUE=DATE must be YYYYMMDD`, { property: name });
    }
    const [year, month, day] = match.slice(1).map(Number);
    if (!validYmd(year, month, day)) {
      reject("invalid-date", `${name} is not a real calendar date`, { property: name });
    }
    return `${match[1]}-${match[2]}-${match[3]}`;
  }
  const param = prop.params[0];
  reject("unsupported-parameter", `Unsupported parameter ${param.name} on ${name}`, { property: name });
}

function parsePriority(prop) {
  rejectParams(prop);
  if (prop.value === "1") return "high";
  if (prop.value === "5") return "medium";
  if (prop.value === "9") return "low";
  if (/^\d+$/.test(prop.value)) {
    const value = Number(prop.value);
    if (Number.isSafeInteger(value) && value >= 0 && value <= 9) {
      reject("lossy-priority", "PRIORITY must be 1, 5 or 9 for an exact round-trip", { property: "PRIORITY" });
    }
  }
  reject("invalid-property", "PRIORITY must be an integer from 0 to 9", { property: "PRIORITY" });
}

function parseSequence(prop) {
  rejectParams(prop);
  if (!/^(0|[1-9]\d*)$/.test(prop.value)) {
    reject("invalid-property", "SEQUENCE must be a non-negative integer", { property: "SEQUENCE" });
  }
  const value = Number(prop.value);
  if (!Number.isSafeInteger(value) || value > 2147483647) {
    reject("invalid-property", "SEQUENCE is out of range", { property: "SEQUENCE" });
  }
  return value;
}

function splitCategories(prop) {
  const parts = [];
  let current = "";
  for (let index = 0; index < prop.value.length; index += 1) {
    const char = prop.value[index];
    if (char === "\\") {
      current += char;
      if (index + 1 < prop.value.length) {
        current += prop.value[index + 1];
        index += 1;
      }
      continue;
    }
    if (char === ",") {
      parts.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  parts.push(current);
  return parts;
}

function parseCategories(prop, seenTags, tags) {
  rejectParams(prop);
  if (prop.value === "") {
    reject("invalid-property", "CATEGORIES must not be empty", { property: "CATEGORIES" });
  }
  for (const raw of splitCategories(prop)) {
    const text = unescapeText(raw, "CATEGORIES");
    if (!text) reject("invalid-property", "CATEGORIES contains an empty item", { property: "CATEGORIES" });
    const tag = text.toLowerCase().split(/\s+/u).join("-");
    if (text !== tag) {
      reject("lossy-category", "CATEGORIES items must already be lowercase tags without whitespace",
        { property: "CATEGORIES" });
    }
    if (UTF8.encode(tag).byteLength > MAX_TAG_BYTES) {
      reject("unsupported-category", `Category does not fit a tag field: ${tag.slice(0, 32)}`,
        { property: "CATEGORIES" });
    }
    if (seenTags.has(tag)) {
      reject("lossy-category", `Duplicate category would not round-trip: ${tag}`, { property: "CATEGORIES" });
    }
    if (raw !== escapeText(tag, "Tag", "CATEGORIES")) {
      reject("lossy-category", "CATEGORIES must use canonical text escaping", { property: "CATEGORIES" });
    }
    seenTags.add(tag);
    tags.push(tag);
  }
}

function decodeCalendar(root, todo) {
  const calProps = new Map();
  for (const prop of root.props) {
    if (prop.name !== "VERSION" && prop.name !== "PRODID") {
      reject("unsupported-property", `Unsupported calendar property: ${prop.name}`, { property: prop.name });
    }
    rejectParams(prop);
    if (calProps.has(prop.name)) {
      reject("duplicate-property", `Duplicate ${prop.name} property`, { property: prop.name });
    }
    calProps.set(prop.name, prop);
  }
  if (!calProps.has("VERSION")) reject("missing-property", "VERSION is required", { property: "VERSION" });
  if (!calProps.has("PRODID")) reject("missing-property", "PRODID is required", { property: "PRODID" });
  const version = calProps.get("VERSION").value;
  if (version !== "2.0") {
    reject("invalid-property", "VERSION must be 2.0", { property: "VERSION" });
  }
  const prodId = validateProdId(calProps.get("PRODID").value);

  const allowed = new Set([
    "UID", "DTSTAMP", "SUMMARY", "DESCRIPTION", "DTSTART", "DUE", "STATUS", "COMPLETED",
    "PERCENT-COMPLETE", "PRIORITY", "CATEGORIES", "CREATED", "LAST-MODIFIED", "SEQUENCE",
  ]);
  const props = new Map();
  const categories = [];
  for (const prop of todo.props) {
    if (!allowed.has(prop.name)) {
      reject("unsupported-property", `Unsupported property: ${prop.name}`, { property: prop.name });
    }
    if (prop.name === "CATEGORIES") {
      if (categories.length) {
        reject("duplicate-property", "Duplicate CATEGORIES property", { property: "CATEGORIES" });
      }
      categories.push(prop);
      continue;
    }
    if (props.has(prop.name)) {
      reject("duplicate-property", `Duplicate ${prop.name} property`, { property: prop.name });
    }
    props.set(prop.name, prop);
  }
  for (const [name, prop] of props) {
    if (name === "DTSTART" || name === "DUE") continue;
    rejectParams(prop);
  }

  if (!props.has("UID")) reject("missing-property", "UID is required", { property: "UID" });
  const uid = validateUid(props.get("UID").value);
  if (!props.has("DTSTAMP")) reject("missing-property", "DTSTAMP is required", { property: "DTSTAMP" });
  const dtstamp = validateUtcStamp(props.get("DTSTAMP").value, "DTSTAMP");
  if (!props.has("SUMMARY")) reject("missing-property", "SUMMARY is required", { property: "SUMMARY" });
  const title = unescapeText(props.get("SUMMARY").value, "SUMMARY");
  if (!wellFormed(title) || !title.trim()) {
    reject("invalid-property", "SUMMARY must not be blank", { property: "SUMMARY" });
  }
  if (title.includes("\n")) {
    reject("unsupported-summary", "Multiline SUMMARY is not supported", { property: "SUMMARY" });
  }
  validateText(title, "SUMMARY", "SUMMARY");

  const notes = props.has("DESCRIPTION") ? unescapeText(props.get("DESCRIPTION").value, "DESCRIPTION") : "";
  validateText(notes, "DESCRIPTION", "DESCRIPTION");

  const start = props.has("DTSTART") ? parseWireMoment(props.get("DTSTART")) : null;
  const due = props.has("DUE") ? parseWireMoment(props.get("DUE")) : null;
  validateDatePair(start, due);

  let status = "NEEDS-ACTION";
  if (props.has("STATUS")) {
    const raw = props.get("STATUS").value;
    if (!/^[A-Za-z-]+$/.test(raw)) {
      reject("invalid-property", "STATUS is malformed", { property: "STATUS" });
    }
    status = raw.toUpperCase();
    if (status === "CANCELLED") {
      reject("unsupported-status", "STATUS:CANCELLED is not supported", { property: "STATUS" });
    }
    if (status !== "NEEDS-ACTION" && status !== "COMPLETED") {
      reject("unsupported-status", `Unsupported STATUS: ${raw}`, { property: "STATUS" });
    }
  }

  let completed = null;
  if (props.has("COMPLETED")) {
    completed = validateUtcStamp(props.get("COMPLETED").value, "COMPLETED");
  }
  let percent = null;
  if (props.has("PERCENT-COMPLETE")) {
    const raw = props.get("PERCENT-COMPLETE").value;
    if (raw !== "100") {
      reject("invalid-completion", "PERCENT-COMPLETE other than 100 is not supported", { property: "PERCENT-COMPLETE" });
    }
    percent = 100;
  }
  if (status === "COMPLETED" && !completed) {
    reject("invalid-completion", "STATUS:COMPLETED requires an exact UTC COMPLETED timestamp", { property: "COMPLETED" });
  }
  if (status !== "COMPLETED" && completed) {
    reject("invalid-completion", "COMPLETED requires STATUS:COMPLETED", { property: "COMPLETED" });
  }
  if (status !== "COMPLETED" && percent !== null) {
    reject("invalid-completion", "PERCENT-COMPLETE requires a completed task", { property: "PERCENT-COMPLETE" });
  }

  const priority = props.has("PRIORITY") ? parsePriority(props.get("PRIORITY")) : "none";

  const tags = [];
  const seenTags = new Set();
  for (const prop of categories) {
    parseCategories(prop, seenTags, tags);
  }

  const created = props.has("CREATED") ? validateUtcStamp(props.get("CREATED").value, "CREATED") : null;
  const lastModified = props.has("LAST-MODIFIED")
    ? validateUtcStamp(props.get("LAST-MODIFIED").value, "LAST-MODIFIED") : null;
  const sequence = props.has("SEQUENCE") ? parseSequence(props.get("SEQUENCE")) : null;

  return {
    uid, title, notes, start, due, status, completed, dtstamp,
    priority, tags, created, lastModified, sequence, prodId,
  };
}

/**
 * Decode one simple VCALENDAR/VTODO into a plain record.
 * Throws IcalError with an explicit code/message for unsupported or ambiguous input.
 */
export function decodeVtodo(calendarData) {
  const { root, todo } = parseComponentLines(calendarData);
  return decodeCalendar(root, todo);
}

const RECORD_KEYS = new Set([
  "uid", "title", "notes", "start", "due", "status", "completed", "dtstamp",
  "priority", "tags", "created", "lastModified", "sequence", "prodId",
]);
const PRIORITIES = new Set(["none", "low", "medium", "high"]);
const PRIORITY_TO_WIRE = { high: "1", medium: "5", low: "9" };

function validateTags(tags) {
  if (!Array.isArray(tags)) reject("invalid-property", "tags must be an array of strings", { property: "CATEGORIES" });
  const out = [];
  const seen = new Set();
  for (const tag of tags) {
    if (typeof tag !== "string" || !tag) {
      reject("invalid-tag", "Each tag must be a non-empty string", { property: "CATEGORIES" });
    }
    validateText(tag, "Tag", "CATEGORIES");
    if (/\s/u.test(tag)) reject("invalid-tag", "Tags must not contain whitespace", { property: "CATEGORIES" });
    if (tag !== tag.toLowerCase()) reject("invalid-tag", "Tags must be lowercase for stable round-trips", { property: "CATEGORIES" });
    if (UTF8.encode(tag).byteLength > MAX_TAG_BYTES) {
      reject("invalid-tag", `Tag exceeds ${MAX_TAG_BYTES} UTF-8 bytes`, { property: "CATEGORIES" });
    }
    if (seen.has(tag)) reject("invalid-tag", `Duplicate tag: ${tag}`, { property: "CATEGORIES" });
    seen.add(tag);
    out.push(tag);
  }
  return out;
}

function normalizeRecord(input, fallback) {
  if (!isObject(input)) reject("invalid-input", "Task record must be a plain object");
  for (const key of Object.keys(input)) {
    if (!RECORD_KEYS.has(key)) {
      reject("unsupported-field", `Unsupported task field: ${key}`, { property: key });
    }
  }
  if (input.uid === undefined) reject("missing-property", "uid is required", { property: "UID" });
  const uid = validateUid(input.uid);
  if (fallback && uid !== fallback.uid) {
    reject("immutable-uid", "UID cannot change for an existing source", { property: "UID" });
  }
  if (input.title === undefined) reject("missing-property", "title is required", { property: "SUMMARY" });
  if (typeof input.title !== "string" || !wellFormed(input.title) || !input.title.trim()) {
    reject("invalid-property", "title must be a non-blank string", { property: "SUMMARY" });
  }
  validateText(input.title, "title", "SUMMARY");
  if (input.title.includes("\n")) {
    reject("unsupported-summary", "Multiline title is not supported", { property: "SUMMARY" });
  }
  const title = input.title;
  if (input.dtstamp === undefined) reject("missing-property", "dtstamp is required", { property: "DTSTAMP" });
  const dtstamp = validateUtcStamp(input.dtstamp, "dtstamp", "DTSTAMP");

  let notes;
  if (input.notes === undefined) notes = fallback ? fallback.notes : "";
  else if (typeof input.notes !== "string") reject("invalid-text", "notes must be a string", { property: "DESCRIPTION" });
  else notes = input.notes;
  validateText(notes, "notes", "DESCRIPTION");

  let start;
  if (input.start === undefined) start = fallback ? fallback.start : null;
  else if (input.start === null) start = null;
  else start = validateAppMoment(input.start, "start", "DTSTART");

  let due;
  if (input.due === undefined) due = fallback ? fallback.due : null;
  else if (input.due === null) due = null;
  else due = validateAppMoment(input.due, "due", "DUE");
  validateDatePair(start, due);

  let completed;
  if (input.completed === undefined) completed = fallback ? fallback.completed : null;
  else if (input.completed === null) completed = null;
  else completed = validateUtcStamp(input.completed, "completed", "COMPLETED");

  let status;
  if (input.status !== undefined) {
    if (input.status === "CANCELLED") {
      reject("unsupported-status", "STATUS:CANCELLED is not supported", { property: "STATUS" });
    }
    if (input.status !== "NEEDS-ACTION" && input.status !== "COMPLETED") {
      reject("unsupported-status", `Unsupported STATUS: ${String(input.status)}`, { property: "STATUS" });
    }
    status = input.status;
  } else if (input.completed !== undefined) {
    status = completed ? "COMPLETED" : "NEEDS-ACTION";
  } else if (fallback) {
    status = fallback.status;
  } else {
    status = completed ? "COMPLETED" : "NEEDS-ACTION";
  }
  if (status === "COMPLETED" && !completed) {
    reject("invalid-completion", "A completed task requires an exact UTC completed timestamp", { property: "COMPLETED" });
  }
  if (status !== "COMPLETED" && completed) {
    reject("invalid-completion", "An open task must not carry a completed timestamp", { property: "COMPLETED" });
  }

  let priority;
  if (input.priority === undefined) priority = fallback ? fallback.priority : "none";
  else if (input.priority === null) priority = "none";
  else if (!PRIORITIES.has(input.priority)) {
    reject("invalid-property", "priority must be none, low, medium or high", { property: "PRIORITY" });
  } else priority = input.priority;

  let tags;
  if (input.tags === undefined) tags = fallback ? fallback.tags.slice() : [];
  else if (input.tags === null) tags = [];
  else tags = validateTags(input.tags);

  let created;
  if (input.created === undefined) created = fallback ? fallback.created : null;
  else if (input.created === null) created = null;
  else created = validateUtcStamp(input.created, "created", "CREATED");

  let lastModified;
  if (input.lastModified === undefined) lastModified = fallback ? fallback.lastModified : null;
  else if (input.lastModified === null) lastModified = null;
  else lastModified = validateUtcStamp(input.lastModified, "lastModified", "LAST-MODIFIED");

  let sequence;
  if (input.sequence === undefined) sequence = fallback ? fallback.sequence : null;
  else if (input.sequence === null) sequence = null;
  else if (!Number.isSafeInteger(input.sequence) || input.sequence < 0 || input.sequence > 2147483647) {
    reject("invalid-property", "sequence must be an integer from 0 to 2147483647", { property: "SEQUENCE" });
  } else sequence = input.sequence;

  let prodId;
  if (input.prodId === undefined) prodId = fallback ? fallback.prodId : DEFAULT_PRODID;
  else prodId = validateProdId(input.prodId);

  return {
    uid, title, notes, start, due, status, completed, dtstamp,
    priority, tags, created, lastModified, sequence, prodId,
  };
}

function sameRecord(a, b) {
  return a.uid === b.uid && a.title === b.title && a.notes === b.notes
    && a.start === b.start && a.due === b.due && a.status === b.status
    && a.completed === b.completed && a.dtstamp === b.dtstamp
    && a.priority === b.priority && a.created === b.created
    && a.lastModified === b.lastModified && a.sequence === b.sequence
    && a.prodId === b.prodId && a.tags.length === b.tags.length
    && a.tags.every((tag, index) => tag === b.tags[index]);
}

function utf8Length(text) {
  const code = text.codePointAt(0);
  if (code <= 0x7f) return 1;
  if (code <= 0x7ff) return 2;
  if (code <= 0xffff) return 3;
  return 4;
}

function foldLine(line) {
  let out = "";
  let width = 0;
  for (const char of line) {
    const length = utf8Length(char);
    if (width + length > 75) {
      out += `${CRLF} `;
      width = 1;
    }
    out += char;
    width += length;
  }
  return out + CRLF;
}

function wireMoment(name, value) {
  if (value.length === 10) {
    return `${name};VALUE=DATE:${value.slice(0, 4)}${value.slice(5, 7)}${value.slice(8, 10)}`;
  }
  return `${name}:${value.slice(0, 4)}${value.slice(5, 7)}${value.slice(8, 10)}`
    + `T${value.slice(11, 13)}${value.slice(14, 16)}00`;
}

function renderRecord(record) {
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    `PRODID:${record.prodId}`,
    "BEGIN:VTODO",
    `UID:${record.uid}`,
    `DTSTAMP:${record.dtstamp}`,
  ];
  if (record.lastModified !== null) lines.push(`LAST-MODIFIED:${record.lastModified}`);
  if (record.created !== null) lines.push(`CREATED:${record.created}`);
  if (record.sequence !== null) lines.push(`SEQUENCE:${record.sequence}`);
  lines.push(`SUMMARY:${escapeText(record.title, "title", "SUMMARY")}`);
  if (record.notes !== "") lines.push(`DESCRIPTION:${escapeText(record.notes, "notes", "DESCRIPTION")}`);
  if (record.start !== null) lines.push(wireMoment("DTSTART", record.start));
  if (record.due !== null) lines.push(wireMoment("DUE", record.due));
  if (record.priority !== "none") lines.push(`PRIORITY:${PRIORITY_TO_WIRE[record.priority]}`);
  if (record.tags.length) {
    lines.push(`CATEGORIES:${record.tags.map((tag) => escapeText(tag, "tag", "CATEGORIES")).join(",")}`);
  }
  lines.push(`STATUS:${record.status}`);
  if (record.completed !== null) {
    lines.push(`COMPLETED:${record.completed}`);
    lines.push("PERCENT-COMPLETE:100");
  }
  lines.push("END:VTODO", "END:VCALENDAR");
  return lines.map(foldLine).join("");
}

function reusableSource(source) {
  const lines = splitRawLines(source);
  if (!lines.length) return null;
  if (lines.some((line) => UTF8.encode(line).byteLength > 75)) return null;
  return lines.map((line) => `${line}${CRLF}`).join("");
}

/**
 * Encode a task record into a complete CRLF iCalendar body.
 * With { source }, unchanged records reuse the existing supported body (normalized to CRLF);
 * omitted optional fields inherit the decoded source so allowed metadata is not dropped.
 */
export function encodeVtodo(task, options = {}) {
  if (!isObject(options)) reject("invalid-input", "Encode options must be an object");
  for (const key of Object.keys(options)) {
    if (key !== "source") reject("unsupported-field", `Unsupported encode option: ${key}`, { property: key });
  }
  let sourceRecord = null;
  if (options.source !== undefined) {
    if (typeof options.source !== "string") reject("invalid-input", "source must be an iCalendar string");
    sourceRecord = decodeVtodo(options.source);
  }
  const record = normalizeRecord(task, sourceRecord);
  if (sourceRecord && sameRecord(sourceRecord, record)) {
    const reused = reusableSource(options.source);
    if (reused !== null) return reused;
  }
  return renderRecord(record);
}
